import { nativeSessionId } from "@stanley2058/lilac-surface-contracts/native/native-protocol";
import type { NativeRuntime } from "@stanley2058/lilac-surface-native/runtime";
import {
  HEARTBEAT_OWNER,
  type ScheduleOwner,
} from "@stanley2058/lilac-workflow/schedules/schedule-domain";
import {
  ScheduleService,
  type CreateScheduleInput,
} from "@stanley2058/lilac-workflow/schedules/schedule-service";
import { SqliteScheduleStore } from "@stanley2058/lilac-workflow/schedules/schedule-store";
import { createSchedulePort } from "../../../src/runtime/schedule-port";

const HOUR_MS = 60 * 60_000;

/** Seeds one schedule for each state. Checks fail, so the check in the seed needs attention. */
export function startFixtureSchedules() {
  const store = new SqliteScheduleStore({ dbPath: ":memory:" });
  let offset = -3 * HOUR_MS;
  const service = new ScheduleService({
    store,
    now: () => Date.now() + offset,
    runCheck: async () => ({ exitCode: 6, output: "curl: (6) Could not resolve host" }),
  });
  const create = (
    threadId: string | null,
    input: Pick<CreateScheduleInput, "title" | "note" | "timing" | "check">,
  ) => {
    const owner: ScheduleOwner =
      threadId === null
        ? HEARTBEAT_OWNER
        : {
            platform: "native",
            sessionId: nativeSessionId(threadId),
            userId: "owner",
            originMessageId: null,
          };
    const { scheduleId } = service.create({ owner, launchKey: input.title, ...input }).unwrap();
    return { owner, scheduleId };
  };
  return {
    service,
    async seed(
      threads: { scheduled: string; history: string },
      runtime: Pick<
        NativeRuntime,
        "deliverJobWake" | "hasJobWake" | "isThreadClosed" | "canRunCommands"
      >,
    ) {
      create(threads.scheduled, {
        title: "Blue kettle stock",
        note: "Tell me when the blue kettle is back in stock.\n\n- Shop: https://example.com/kettle\n- Stay quiet while it is sold out.",
        timing: { kind: "every", minutes: 120 },
        check: { command: "curl -fsS https://example.com/kettle | grep -q 'In stock'", cwd: "/" },
      });
      create(threads.history, {
        title: "Morning release summary",
        note: "Summarize what merged since the last summary.\n\nLast covered: #482",
        timing: { kind: "cron", expression: "0 9 * * 1-5" },
      });
      create(null, {
        title: "Passport renewal",
        note: "Tell the owner when the passport office lists free times.\n\nSend to client=native, session=dm.",
        timing: { kind: "every", minutes: 1440 },
      });
      const paused = create(threads.history, {
        title: "Weekly dependency audit",
        note: "List outdated packages with known vulnerabilities.",
        timing: { kind: "cron", expression: "30 10 * * 1" },
      });
      service.update(paused.owner, paused.scheduleId, { enabled: false }).unwrap();
      offset = 0;
      service.start(
        createSchedulePort({
          runner: () => ({ isSessionBusy: () => false }),
          isBashDisabled: () => false,
          safetyMode: () => "trusted",
          native: () => runtime,
          discord: () => null,
          heartbeat: () => null,
        }),
      );
      await service.tick();
      await service.checksSettled();
    },
    async stop() {
      await service.stop();
      store.close();
    },
  };
}
