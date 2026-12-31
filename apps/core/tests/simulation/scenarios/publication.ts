import path from "node:path";
import type { CorePreparedRequestEnvelope } from "@stanley2058/lilac-request-delivery";
import type { Domain } from "../engine/decisions";
import { SimulatedProcess } from "../engine/process";
import type { Scenario, World } from "../engine/run-case";
import { simulatedUuid, type Generation } from "../engine/simulation";
import { SimulatedBlobs } from "../models/blob-store";
import { createSimulatedRawBus } from "../models/raw-bus";
import { SimulatedRedis } from "../models/redis";
import { RedisFaults } from "../models/redis-faults";
import { leftovers } from "../models/redis-leftovers";
import { parseStreamId } from "../models/redis-streams";
import { StoredDamage } from "../models/sqlite-damage";
import { StoredRows } from "../models/sqlite-rows";

const REQUEST_STREAM = "cmd.request";
/** What Core allows its startup beyond the lifetime of a claim. */
const STARTUP_ALLOWANCE_MS = 5_000;
const SUBMISSION_GAPS: Domain = [0, 10, 500, 20_000, 31_000];

/**
 * What Redis knows of a publication expires after a week. A request that Core has not recorded as published by then is
 * sent once more, and the runner knows it by its record.
 */
function isRepeatedTooSoon(entries: readonly string[], expiryMs: number): boolean {
  const times = entries.map((id) => parseStreamId(id).ms);
  return times.some((at, index) => index > 0 && at - times[index - 1]! < expiryMs);
}

type Row = {
  readonly id: string;
  readonly state: string;
  readonly streamId: string | null;
  readonly createdAt: number;
};

function request(index: number) {
  const requestDeliveryId = simulatedUuid(`request-${index}`);
  const requestId = `request-${index}`;
  const envelope: CorePreparedRequestEnvelope = {
    headers: { request_id: requestId, session_id: "session-1", request_client: "discord" },
    data: {
      requestDeliveryId,
      queue: "prompt",
      messages: [{ role: "user", content: `Synthetic request ${index}` }],
    },
  };
  return { requestDeliveryId, requestId, envelope, inputHandles: [] };
}

/**
 * Core's request coordinator, its SQLite store and its bus client, started and recovered in the order that
 * `create-core-runtime.ts` uses. A component test: no consumer reads the stream.
 */
export const publication: Scenario = {
  name: "publication",
  limits: { events: 5_000, eventsPerInstant: 500, virtualMs: 60 * 60_000 },
  recoveryMs: 3 * 60_000,
  rates: {
    crash: [0, 0.03, 0.12],
    pause: [0, 0, 0.03],
    stall: [0, 0, 0.03],
    net: [0, 0, 0.05, 0.2],
    send: [0, 0.05, 0.3],
    reply: [0, 0.05, 0.3],
    late: [0, 0, 0.1],
    order: [0, 0.3],
    unsent: [0, 0.5],
    gap: [0.5],
    cut: [0, 0.05],
    sqlite: [0, 0.03],
    clock: [0, 0.03],
    suspend: [0, 0, 0.005],
    skew: [0, 0.5],
    cpu: [0, 0, 0.05],
    rows: [0.2],
    "redis-restart": [0.02, 0.1],
    "redis-down": [0.5],
    "redis-full": [0.02, 0.1],
  },
  parameters: (random) => ({
    requests: 1 + Math.floor(random() * 3),
    // Core waits longer than a claim lives. A short wait reaches the deadline in more of the cases.
    claimWait: random() < 0.5 ? "startup" : "short",
    recovery: random() < 0.5 ? "running" : "restart",
    trouble: ["none", "none", "refuses", "loses"][Math.floor(random() * 4)]!,
    stored: random() < 0.8 ? "whole" : "damaged",
  }),
  exhaustive: ["startup", "short"].flatMap((claimWait) =>
    [1, 2].map((requests) => ({ requests, claimWait, recovery: "restart" })),
  ),
  simpler(parameters) {
    const requests = Number(parameters.requests);
    return [
      ...(parameters.trouble === "refuses" || parameters.trouble === "loses"
        ? [{ ...parameters, trouble: "none" }]
        : []),
      ...(requests > 1 ? [{ ...parameters, requests: requests - 1 }] : []),
    ];
  },
  async create({ simulation, production, parameters, directory }): Promise<World> {
    const { eventBus, requestDelivery } = production;
    const dbPath = path.join(directory, "request-delivery.db");
    const rowsOfCore = new StoredRows(simulation, dbPath, "request_delivery_records");
    const damage = new StoredDamage(simulation, dbPath, [
      {
        table: "request_delivery_records",
        id: "request_delivery_id",
        columns: ["envelope_json", "input_handles_json"],
      },
    ]);
    const blobs = SimulatedBlobs.inMemory(simulation);
    const redis = new SimulatedRedis(simulation);
    const faults = new RedisFaults(simulation, redis, {
      restarts: parameters.trouble === "loses" ? "recent" : undefined,
      full: parameters.trouble === "refuses",
      outlastsRetries: true,
    });
    /** The entries that Redis has lost, by request. */
    const lost = new Map<string, string>();
    redis.onRestart(({ before }) => {
      const key = redis.streamKey(REQUEST_STREAM);
      const kept = new Set(redis.keyspace.stream(key)?.entries.map(({ id }) => id));
      for (const { id, fields } of before.stream(key)?.entries ?? []) {
        if (kept.has(id)) continue;
        const requestDeliveryId = [...labels.keys()].find((each) => fields.data?.includes(each));
        if (requestDeliveryId) lost.set(id, requestDeliveryId);
      }
    });
    const claimTtlMs = eventBus.REQUEST_PUBLICATION_CLAIM_TTL_MS;
    const timeoutMs = parameters.claimWait === "short" ? 2_000 : claimTtlMs + STARTUP_ALLOWANCE_MS;
    const labels = new Map<string, string>();
    const prepared = new Set<string>();
    const total = Number(parameters.requests);
    let submissions = 0;
    let probed = false;
    let core:
      | {
          readonly generation: Generation;
          readonly submit: (index: number) => void;
        }
      | undefined;

    const boot = (generation: Generation): void => {
      if (parameters.stored === "damaged") damage.strike(generation);
      generation.task("startup", async () => {
        const blobStore = await blobs.open(generation);
        const { store, coordinator } = requestDelivery.createCoreRequestDelivery({
          dbPath,
          blobStore,
        });
        generation.onEnd(() => store.close());
        const attempts: Array<{ readonly id: string; readonly at: number }> = [];
        const raw = createSimulatedRawBus({
          generation,
          redis,
          claimTtlMs,
          label: (id) => labels.get(id) ?? id,
          onClaimAttempt: (id) => attempts.push({ id, at: simulation.now }),
        });
        const publisher = requestDelivery.createLilacBusRequestDeliveryPublisher(
          eventBus.createLilacBus(raw),
        );
        const deadline = simulation.now + timeoutMs;
        const recovery = await coordinator
          .recoverPreparedPublications(publisher, {
            claimWait: { timeoutMs, now: () => performance.now(), sleep: Bun.sleep },
          })
          .catch((error: unknown) => {
            if (parameters.stored !== "damaged" || generation.failedStatements.length > 0)
              throw error;
            return simulation.violation({
              invariant: "damaged-request-does-not-stop-core",
              operation: "recoverPreparedPublications",
              detail: String(error),
            });
          });
        const failures = recovery.match({
          ok: (summary) => summary.failures,
          err: (error) => [error],
        });
        for (const failure of failures) requireFinalAttempt(failure, deadline, attempts);
        if (failures.length > 0) {
          process.exit(failures[0]!.name);
          return;
        }
        const log = (message: string): void => generation.note(`logs ${message}`);
        // Absent in older revisions of Core.
        requestDelivery.startRequestPublicationRetry?.({
          coordinator,
          publisher,
          logger: { info: log, warn: log, error: log },
          reportFatalPanic: (panic) => generation.uncaught("the retry of publications", panic),
        });
        core = {
          generation,
          submit(index) {
            generation.task(`submit(${index})`, async () => {
              const outcome = await coordinator.prepareAndPublish(request(index), publisher);
              simulation.note(
                `submit(${index}) = ${outcome.match({ ok: ({ status }) => status, err: (error) => error.name })}`,
              );
            });
          },
        };
        simulation.note(`${generation.id} ready`);
        for (const send of waitingUsers.splice(0)) send();
      });
    };
    const process = new SimulatedProcess(simulation, "core", boot);
    process.startAfter(0);

    /** The wait exists so that a claim which expires before its deadline is tried again by then. */
    const requireFinalAttempt = (
      failure: Error,
      deadline: number,
      attempts: readonly { readonly id: string; readonly at: number }[],
    ): void => {
      if (!("outcome" in failure) || failure.outcome !== "contended") return;
      if (!("requestDeliveryId" in failure)) return;
      const id = String(failure.requestDeliveryId);
      const claim = redis.claims.findLast((entry) => entry.requestDeliveryId === id);
      if (!claim || claim.expiresAt >= deadline) return;
      if (attempts.some((attempt) => attempt.id === id && attempt.at >= claim.expiresAt)) return;
      simulation.violation({
        invariant: "claim-wait-final-attempt",
        operation: "recoverPreparedPublications",
        detail:
          `Recovery gave up on ${labels.get(id)} at ${simulation.now} without trying again after its claim ` +
          `expired at ${claim.expiresAt}. The wait ended at ${deadline}.`,
      });
    };

    /** Users wait for a stopped Core. A message that Core never saw is not its responsibility. */
    const waitingUsers: Array<() => void> = [];
    const submit = (index: number): void => {
      labels.set(request(index).requestDeliveryId, `request-${index}`);
      const send = (): void => {
        if (!core?.generation.alive) {
          waitingUsers.push(send);
          return;
        }
        submissions += 1;
        core.submit(index);
        if (index < total) submit(index + 1);
      };
      simulation.schedule({
        id: `user submits request-${index}`,
        at: simulation.now + Number(simulation.choose(`gap:request-${index}`, SUBMISSION_GAPS)),
        owner: undefined,
        run: send,
      });
    };
    submit(1);

    const rows = (): readonly Row[] =>
      rowsOfCore.read<Row>(
        `SELECT request_delivery_id AS id, state, publication_stream_id AS streamId, created_at AS createdAt
         FROM request_delivery_records ORDER BY created_at, request_delivery_id`,
      );
    const published = (id: string): readonly string[] =>
      (redis.streams.get(REQUEST_STREAM) ?? [])
        .filter((entry) => entry.fields.data?.includes(id))
        .map((entry) => entry.id);

    return {
      processes: [process],
      services: [faults],
      get submitted() {
        return submissions >= total;
      },
      afterFaults() {
        if (parameters.recovery === "restart") process.restart();
      },
      check() {
        const current = rows();
        const present = new Set(current.map((row) => row.id));
        for (const id of prepared) {
          if (present.has(id)) continue;
          simulation.violation({
            invariant: "prepared-request-retained",
            operation: "request_delivery_records",
            detail: `The prepared record of ${labels.get(id)} is gone`,
          });
        }
        for (const row of current) {
          prepared.add(row.id);
          const entries = published(row.id);
          if (isRepeatedTooSoon(entries, requestDelivery.REQUEST_DELIVERY_RECEIPT_RETENTION_MS)) {
            simulation.violation({
              invariant: "single-publication",
              operation: "publishClaimedRequest",
              detail: `${labels.get(row.id)} is in the stream as ${entries.join(" and ")}`,
            });
          }
          if (row.streamId !== null && !lost.has(row.streamId) && !entries.includes(row.streamId)) {
            simulation.violation({
              invariant: "publication-receipt",
              operation: "recordPublication",
              detail: `${labels.get(row.id)} recorded ${row.streamId}, but the stream has ${entries.join(" and ")}`,
            });
          }
          if (row.state === "terminal") {
            simulation.violation({
              invariant: "transport-failure-is-not-final",
              operation: "terminalize",
              detail: `${labels.get(row.id)} became terminal, but no consumer has seen it`,
            });
          }
        }
      },
      outstanding() {
        const current = rows();
        // Core skips a record that it cannot read, and goes on with the others.
        const waiting = current
          .filter((row) => row.streamId === null && !damage.ids.has(row.id))
          .map((row) => `${labels.get(row.id)} is ${row.state} without a publication`);
        // Core looks again at a publication by its age. After a clock went back, that starts when the clock
        // has passed the time of the record again.
        const now = simulation.wallOf("core");
        const unchecked = new Set([
          ...damage.ids,
          ...current.filter(({ createdAt }) => createdAt > now).map(({ id }) => id),
        ]);
        for (const { id, streamId } of current) {
          if (streamId === null || !lost.has(streamId) || unchecked.has(id)) continue;
          waiting.push(`${labels.get(id)} is lost, and nobody publishes it again or ends it`);
        }
        if (!core?.generation.alive) waiting.push("core is not ready");
        if (submissions < Math.max(total, labels.size)) waiting.push("a request is not submitted");
        if (waiting.length > 0 || !probed) return waiting;
        return leftovers(redis, {
          keptTopics: [REQUEST_STREAM],
          keepsReceipt: (id) => unchecked.has(id),
        });
      },
      probe() {
        probed = true;
        submit(total + 1);
      },
      close() {
        rowsOfCore.close();
      },
    };
  },
};
