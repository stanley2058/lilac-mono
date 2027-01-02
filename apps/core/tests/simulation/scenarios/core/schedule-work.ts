import { ScheduleRows } from "../../models/schedule-rows";
import { loadSchedules, SimulatedSchedules } from "../../models/schedules";
import type { Production } from "../../production";
import { NO_EXTRA, type ExtraWork } from "./extra-work";
import { scheduleChecks } from "./schedule-checks";
import { discordReach } from "./schedule-reach";
import { scheduleToolChecks } from "./schedule-tool-checks";
import type { CoreState } from "./state";

/** An agent that makes schedules, and that they wake later. */
export async function scheduleWork(state: CoreState, production: Production): Promise<ExtraWork> {
  const { simulation, model, directory } = state;
  const rows = new ScheduleRows(simulation, directory);
  const loaded = await loadSchedules(production);
  const hasHeartbeat = (state.parameters.heartbeat ?? "off") !== "off";
  const schedules = new SimulatedSchedules(
    simulation,
    model,
    loaded,
    production.Result,
    rows,
    hasHeartbeat,
    state.parameters.lookups === "fail",
  );
  const check = scheduleChecks(state, schedules, rows, discordReach(state, schedules));
  return {
    ...NO_EXTRA,
    extendCore: schedules.extendCore,
    checks: [
      scheduleToolChecks(state, schedules, (message) => state.chat.withIds(message.split("/")[0]!)),
      check,
    ],
    awaited: () => check.awaited(),
    afterFaults: () => schedules.calm(),
    close: () => rows.close(),
  };
}
