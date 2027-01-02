import { ScheduleRows } from "../../models/schedule-rows";
import { loadSchedules, SimulatedSchedules } from "../../models/schedules";
import type { Production } from "../../production";
import { scheduleChecks } from "../core/schedule-checks";
import { scheduleToolChecks } from "../core/schedule-tool-checks";
import { NONE, type Extra, type Users } from "./extras";
import { nativeReach, sessionOf, threadIn } from "./schedule-reach";
import { ScheduleUsers } from "./schedule-users";
import { ScheduleViews } from "./schedule-views";
import { SecondThoughts } from "./second-thoughts";
import type { NativeState } from "./state";

/** An agent that makes schedules in the conversations of the web client, and that they wake later. */
export async function scheduleExtra(
  state: NativeState,
  production: Production,
  users: Users,
): Promise<Extra> {
  const { simulation, model, directory, history } = state;
  const rows = new ScheduleRows(simulation, directory);
  const schedules = new SimulatedSchedules(
    simulation,
    model,
    await loadSchedules(production),
    production.Result,
    rows,
    false,
    state.parameters.lookups === "fail",
    {
      areTogether: (message, other) => state.threadOf(message) === state.threadOf(other),
      workIn: (session) => history.threads.get(threadIn(session))?.activeRunId,
    },
  );
  const thoughts = new SecondThoughts(state, users);
  const runs = scheduleChecks(state, schedules, rows, nativeReach(state, schedules));
  const views = new ScheduleViews(state, schedules, rows, users.scene);
  const checks = [
    new ScheduleUsers(state, schedules, rows, users.scene, thoughts),
    thoughts,
    scheduleToolChecks(state, schedules, (message) => {
      const threadId = state.threadOf(message.split("/")[0]!);
      return threadId && sessionOf(threadId);
    }),
    runs,
    views,
  ];
  return {
    ...NONE,
    extendCore: schedules.extendCore,
    check() {
      for (const check of checks) check.check();
    },
    hasNews: (call) => [...schedules.readers.values()].some((readers) => readers.includes(call)),
    // A case waits for the next run, which can take longer than Core may need for its work.
    isWaiting: () => runs.awaited().length > 0,
    unfinished: () => runs.awaited(),
    checkRest: () => views.checkRest(),
    afterFaults: () => schedules.calm(),
    close: () => rows.close(),
  };
}
