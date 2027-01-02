import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createMemoryBlobStore } from "@stanley2058/lilac-blob-storage";
import { JobService } from "@stanley2058/lilac-execution/jobs/job-service";
import { SqliteJobStore } from "@stanley2058/lilac-execution/jobs/job-store";
import {
  createCoreRequestDelivery,
  type CorePreparedRequestEnvelope,
} from "@stanley2058/lilac-request-delivery";
import type { RequestDeliveryPublisher } from "@stanley2058/lilac-request-delivery";
import { formatDiscordJobWakeRequestId } from "@stanley2058/lilac-surface-contracts/request-ids";
import type { DiscordRequestRouter } from "@stanley2058/lilac-surface-discord/discord-request-router";
import { createDiscordRequestDelivery } from "@stanley2058/lilac-surface-discord/discord-request-router/publish";
import { Result } from "better-result";
import { expect, it } from "bun:test";
import { startJobWakes } from "../../src/runtime/job-wakes";

const redisIsAway: RequestDeliveryPublisher<CorePreparedRequestEnvelope> = {
  acquire: async () => Result.err(new Error("Connection is closed")),
  publish: async () => Result.err(new Error("Connection is closed")),
  confirm: async () => Result.err(new Error("Connection is closed")),
  abandon: async () => Result.err(new Error("Connection is closed")),
  classifyFailure: (error) => ({ certainty: "ambiguous", code: error.name }),
};

it("waits for the first Discord wake to end before delivering a later job", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "job-wakes-"));
  const blobStore = (await createMemoryBlobStore()).unwrap();
  const { coordinator, store } = createCoreRequestDelivery({
    dbPath: path.join(directory, "request-delivery.db"),
    blobStore,
  });
  const jobStore = new SqliteJobStore({ dbPath: path.join(directory, "jobs.db") });
  const jobs = new JobService({
    store: jobStore,
    logDir: path.join(directory, "logs"),
    wakeRetryDelaysMs: [1],
  });
  const delivery = createDiscordRequestDelivery({ store, coordinator, publisher: redisIsAway });
  const wakeIds: string[] = [];
  const first = Promise.withResolvers<void>();
  const repeated = Promise.withResolvers<void>();
  const publishJobWake: DiscordRequestRouter["publishJobWake"] = async ({ wakeId, sessionId }) => {
    wakeIds.push(wakeId);
    if (wakeIds.length === 2) repeated.resolve();
    const requestId = formatDiscordJobWakeRequestId({ channelId: sessionId, wakeId });
    const published = await delivery.prepareAndPublish({
      requestDeliveryId: wakeId,
      requestId,
      envelope: {
        headers: { request_id: requestId, session_id: sessionId, request_client: "discord" },
        data: { requestDeliveryId: wakeId, queue: "prompt", messages: [] },
      },
      inputHandles: [],
    });
    if (wakeIds.length === 1) first.resolve();
    return published.map(() => "accepted" as const);
  };
  let looks = 0;
  const looked = Promise.withResolvers<void>();
  const isSessionBusy = () => {
    looks += 1;
    if (looks === 10) looked.resolve();
    return false;
  };
  try {
    startJobWakes(
      jobs,
      {
        agentRunner: { isSessionBusy } as never,
        native: null,
        router: { publishJobWake } as DiscordRequestRouter,
      },
      store,
    );
    const start = (toolCallId: string) =>
      jobs.start({
        owner: {
          requestId: "discord:channel:origin",
          requestDeliveryId: null,
          sessionId: "channel",
          platform: "discord",
          userId: "owner",
          originMessageId: "origin",
          runProfile: "primary",
        },
        toolCallId,
        mode: "service",
        label: "build",
        launch: {
          kind: "in-process",
          cwd: directory,
          redactedCommand: "true",
          run: async () => ({ stdout: "", stderr: "", exitCode: 0 }),
        },
      });
    (await start("first")).unwrap();
    await first.promise;
    (await start("second")).unwrap();
    await looked.promise;
    expect(wakeIds).toHaveLength(1);

    const [requestDeliveryId = ""] = wakeIds;
    await coordinator.handleDelivery(requestDeliveryId);
    (await coordinator.terminalize({ requestDeliveryId, outcome: { kind: "failed" } })).unwrap();
    await repeated.promise;
    expect(new Set(wakeIds).size).toBe(2);
  } finally {
    await jobs.close();
    jobStore.close();
    store.close();
    await rm(directory, { recursive: true, force: true });
  }
});
