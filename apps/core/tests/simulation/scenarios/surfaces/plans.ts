import type { Domain } from "../../engine/decisions";
import { kitOf, type Kit, type Script } from "../../models/tools/kits";
import type { Maker, PlannedCall } from "../../models/tools/plan";
import type { CoreState } from "../core/state";
import type { NativeState } from "../native/state";
import type { Relays } from "./relays";

const VIEWS: Domain = ["messages", "activity"];
/** Further away than any case lasts. */
const YEARLY = "30 12 1 7 *";

/** An agent gets some tools only when it has looked for them. */
const finds =
  (query: string): Maker =>
  () => ({ toolName: "find_tools", input: { query } });
const controls = (act: Maker): Script => [
  () => [finds("message, steer, or interrupt threads")],
  () => [act],
];
export const FIND_SCHEDULE = finds("run yourself later: reminders, recurring tasks");
export const LIST_SCHEDULES: PlannedCall = {
  toolName: "schedule",
  input: { action: "list", all: true },
};

/** What an agent does to reach the other surface. The agents of both can try all of it. */
export function surfacesKit(chat: CoreState, web: NativeState, relays: Relays): Kit {
  const { simulation } = chat;
  const channels = Array.from(
    { length: Number(chat.parameters.channels) },
    (_, index) => `channel-${index + 1}`,
  ) as unknown as Domain;
  const channelFor = (id: string): string => String(simulation.choose(`channel:${id}`, channels));
  const discord = (channel: string): string => `discord:${chat.chat.server.idOf(channel)}`;
  const context = (id: string, ref: string): PlannedCall => ({
    toolName: "context",
    input: { action: "read", ref, view: String(simulation.choose(`view:${id}`, VIEWS)) },
  });
  const scripts: Kit["scripts"] = {
    relays: controls((id) => relays.send(id, channelFor(id), "auto")),
    steers: controls((id) => relays.send(id, channelFor(id), "steer")),
    "continues-a-thread": controls((id) => {
      const channel = channelFor(id);
      return relays.send(id, channel, "auto", chat.chat.list(channel).at(-1)?.id);
    }),
    "stops-discord": controls((id) => ({
      toolName: "orchestrate",
      input: { action: "interrupt", ref: discord(channelFor(id)) },
    })),
    "reads-discord": [() => [(id) => context(id, discord(channelFor(id)))]],
    "reads-native": [
      () => [
        (id) => {
          const threads = web.history.order.map((_, index) => index + 1) as unknown as Domain;
          const thread = Number(simulation.choose(`conversation:${id}`, threads));
          return context(id, `native:${web.history.order[thread - 1]}`);
        },
      ],
    ],
    "plans-a-run": [
      () => [FIND_SCHEDULE],
      () => [
        (id) => ({
          toolName: "schedule",
          input: { action: "create", title: id, note: `Tell of ${id}.`, cron: YEARLY },
        }),
      ],
    ],
  };
  return kitOf(scripts, ["relays", "steers", "steers"]);
}
