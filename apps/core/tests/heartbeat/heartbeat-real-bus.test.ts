import { afterEach, describe, expect, it, spyOn } from "bun:test";
import { Result } from "better-result";
import { lilacEventTypes, type CmdRequestMessageData } from "@stanley2058/lilac-event-bus";
import { deriveRequestDeliveryId } from "@stanley2058/lilac-event-bus/request-delivery-id";
import { parseCoreConfigV3ToUniversal } from "@stanley2058/lilac-utils";
import {
  HEARTBEAT_DISCOVERY_ID,
  type Schedule,
} from "@stanley2058/lilac-workflow/schedules/schedule-domain";
import { ScheduleService } from "@stanley2058/lilac-workflow/schedules/schedule-service";
import { SqliteScheduleStore } from "@stanley2058/lilac-workflow/schedules/schedule-store";
import { startHeartbeatServiceResult } from "../../src/heartbeat/heartbeat-service";
import {
  createRealCoreBusFixture,
  withBusDeadline,
} from "../../../../packages/request-delivery/tests/helpers/real-core-bus";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function discoverySchedule(): Schedule {
  const store = new SqliteScheduleStore({ dbPath: ":memory:" });
  const schedules = new ScheduleService({
    store,
    runCheck: async () => ({ exitCode: 0, output: "" }),
  });
  schedules.syncHeartbeatDiscovery("*/30 * * * *").unwrap();
  const discovery = store.get(HEARTBEAT_DISCOVERY_ID).unwrap()!;
  store.close();
  return discovery;
}
const discovery = discoverySchedule();
const wakeId = (name: string) => deriveRequestDeliveryId("schedule-run", name);

describe("heartbeat through the production Redis bus", () => {
  it("publishes durable idle requests and consumes lifecycle events to suppress and resume them", async () => {
    const fixture = await createRealCoreBusFixture();
    cleanups.push(() => fixture.close());
    let now = Date.now();
    const config = parseCoreConfigV3ToUniversal({
      configVersion: 3,
      surface: { heartbeat: { enabled: true, quietAfterActivityMs: 1 } },
    });
    const received: CmdRequestMessageData[] = [];
    const arrivals = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
    const subscription = (
      await fixture.bus.subscribeTopic(
        "cmd.request",
        { mode: "fanout", subscriptionId: "heartbeat-observer" },
        async (message) => {
          received.push(message.data);
          arrivals[received.length - 1]?.resolve();
          return Result.ok(undefined);
        },
        () => "commit",
      )
    ).unwrap();
    const service = (
      await startHeartbeatServiceResult({
        bus: fixture.bus,
        subscriptionId: "heartbeat",
        schedules: { syncHeartbeatDiscovery: () => Result.ok(undefined) },
        hasFinishedWake: () => true,
        hasUnfinishedRequest: () => Result.ok(true),
        config,
        now: () => now,
        reportFatalError: (error) => {
          throw error;
        },
      })
    ).unwrap();
    const stopService = async () => {
      const stopped = await service.stopOutcome();
      if (stopped.kind === "panic") throw stopped.panic;
      stopped.result.unwrap();
    };
    const lifecycle = async (
      requestId: string,
      sessionId: string,
      state: "running" | "resolved",
    ) => {
      const published = (
        await fixture.bus.publish(
          lilacEventTypes.EvtRequestLifecycleChanged,
          { state, ts: now },
          { headers: { request_id: requestId, session_id: sessionId, request_client: "unknown" } },
        )
      ).unwrap();
      await fixture.waitForCommit(published.id);
    };
    const requests = async () =>
      (
        await fixture.bus.fetchTopic("cmd.request", { offset: { type: "begin" }, limit: 10 })
      ).unwrap().messages;
    try {
      await lifecycle("external", "discord-channel", "running");
      expect(service.mustWait(discovery)).toBe(true);
      await lifecycle("external", "discord-channel", "resolved");
      now += config.surface.heartbeat.retryBusyMs;
      expect(service.mustWait(discovery)).toBe(false);
      (
        await service.deliver({ schedule: discovery, wakeId: wakeId("first"), text: "Wake" })
      ).unwrap();
      await withBusDeadline(arrivals[0]!.promise, "first heartbeat request");
      expect(received[0]).toMatchObject({
        queue: "prompt",
        runPolicy: "idle_only_global",
        origin: { kind: "heartbeat", reason: "interval" },
      });
      expect(
        fixture.store.load(received[0]!.requestDeliveryId).unwrap().publication?.streamId,
      ).toBeString();
      expect(service.mustWait(discovery)).toBe(true);
      const first = (await requests())[0]!;
      expect(first.msg.headers).toMatchObject({
        session_id: "__heartbeat__",
        request_client: "unknown",
      });
      await lifecycle(first.msg.headers!.request_id!, "__heartbeat__", "resolved");
      now += 10;
      expect(service.mustWait(discovery)).toBe(false);
      (
        await service.deliver({ schedule: discovery, wakeId: wakeId("second"), text: "Wake" })
      ).unwrap();
      await withBusDeadline(arrivals[1]!.promise, "heartbeat after completion");
      expect(received[1]!.requestDeliveryId).not.toBe(received[0]!.requestDeliveryId);
      expect(await requests()).toHaveLength(2);
    } finally {
      await stopService();
      (await subscription.stop()).unwrap();
      await fixture.close();
    }
  });

  it("waits for a request that Core publishes later instead of sending another", async () => {
    const fixture = await createRealCoreBusFixture();
    cleanups.push(() => fixture.close());
    const publish = spyOn(fixture.raw, "publishClaimedRequest").mockRejectedValueOnce(
      new Error("Synthetic transport interruption"),
    );
    const service = (
      await startHeartbeatServiceResult({
        bus: fixture.bus,
        subscriptionId: "heartbeat",
        schedules: { syncHeartbeatDiscovery: () => Result.ok(undefined) },
        hasFinishedWake: () => true,
        hasUnfinishedRequest: () => Result.ok(true),
        config: parseCoreConfigV3ToUniversal({
          configVersion: 3,
          surface: { heartbeat: { enabled: true, quietAfterActivityMs: 1 } },
        }),
        reportFatalError: (error) => {
          throw error;
        },
      })
    ).unwrap();
    try {
      const sent = await service.deliver({
        schedule: discovery,
        wakeId: wakeId("first"),
        text: "Wake",
      });
      expect(sent.unwrap()).toBe("accepted");
      expect(service.mustWait(discovery)).toBe(true);
      expect(publish).toHaveBeenCalledTimes(1);
    } finally {
      publish.mockRestore();
      const stopped = await service.stopOutcome();
      if (stopped.kind === "panic") throw stopped.panic;
      stopped.result.unwrap();
    }
  });
});
