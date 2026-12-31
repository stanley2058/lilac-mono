import {
  createRedisStreamsBus,
  REQUEST_PUBLICATION_CLAIM_TTL_MS,
  type RawBus,
} from "@stanley2058/lilac-event-bus";
import type Redis from "ioredis";
import type { Generation } from "../engine/simulation";
import type { Production } from "../production";
import type { RedisServer } from "./redis";
import { createSimulatedRedisClient, type RedisClientOptions } from "./redis-client";

/** Core's own limit. */
export const SUBSCRIBER_CONNECTIONS = 384;

/** The pool of core-event-bus.ts, without the connections that it opens in advance. */
function subscriberPool(cap: number) {
  const max = Math.min(16, cap);
  return { max, autoscale: { enabled: true, min: max, cap, cooldownMs: 30_000 } };
}

export type SimulatedRawBus = {
  /** What Core's bus and its dead letters run on. */
  readonly redis: Redis;
  readonly bus: ReturnType<typeof createRedisStreamsBus>;
};

/**
 * The bus of one Core instance: production's own, over a simulated connection to a simulated Redis. Every
 * command crosses the simulated network. What it logs as a warning or an error goes to the trace.
 */
export function connectSimulatedBus(input: {
  readonly generation: Generation;
  readonly redis: RedisServer;
  readonly eventBus?: Pick<Production["eventBus"], "createRedisStreamsBus">;
  readonly label?: (requestDeliveryId: string) => string;
  /** See RedisClientOptions. */
  readonly resend?: RedisClientOptions["resend"];
  /** A subscription has ended with an error. Its topic has no other reader in this process. */
  readonly onDeaf?: (topic: string, mode: string, reader?: string) => void;
  readonly named?: RedisClientOptions["named"];
  /** How many subscriptions can have a connection at once. */
  readonly connections?: number;
  readonly onLog?: (event: string) => void;
}): SimulatedRawBus {
  const { generation, redis: server, label = (id) => id, resend = false } = input;
  const create = input.eventBus?.createRedisStreamsBus ?? createRedisStreamsBus;
  const redis = createSimulatedRedisClient({
    generation,
    server,
    label,
    resend,
    ...(input.named ? { named: input.named } : {}),
  });
  const bus = create({
    redis,
    ownsRedis: true,
    subscriberPool: subscriberPool(input.connections ?? SUBSCRIBER_CONNECTIONS),
  });
  const log = (event: string): void => {
    generation.note(`logs ${event}`);
    input.onLog?.(event);
  };
  const logger = { debug() {}, info() {}, warn: log, error: log };
  // The bus makes its own logger, which would write what a campaign provokes to the terminal.
  Reflect.set(bus, "logger", logger);
  if (input.onDeaf) reportDeaf(generation, bus, input.onDeaf);
  return { redis, bus };
}

function reportDeaf(
  generation: Generation,
  bus: RawBus,
  onDeaf: (topic: string, mode: string, reader?: string) => void,
): void {
  const subscribe = bus.subscribe.bind(bus);
  bus.subscribe = async (topic, options, ...rest) => {
    const subscribed = await subscribe(topic, options, ...rest);
    const report = (error: Error): void => {
      if (!generation.alive) return;
      generation.note(`hears no more of ${topic}: ${error.message}`);
      onDeaf(topic, options.mode, "subscriptionId" in options ? options.subscriptionId : undefined);
    };
    subscribed.tap(({ done }) => {
      void done.then((ended) => ended.tapError(report), report);
    });
    return subscribed;
  };
}

export function createSimulatedRawBus(input: {
  readonly generation: Generation;
  readonly redis: RedisServer;
  readonly claimTtlMs: number;
  /** Names a request in event identities, which must not depend on the build under test. */
  readonly label: (requestDeliveryId: string) => string;
  readonly onClaimAttempt?: (requestDeliveryId: string) => void;
}): RawBus {
  if (input.claimTtlMs !== REQUEST_PUBLICATION_CLAIM_TTL_MS) {
    throw new Error(`The simulated bus does not implement a claim of ${input.claimTtlMs} ms`);
  }
  const { bus } = connectSimulatedBus(input);
  const acquire = bus.acquireRequestPublicationClaim.bind(bus);
  bus.acquireRequestPublicationClaim = (requestDeliveryId) => {
    input.onClaimAttempt?.(requestDeliveryId);
    return acquire(requestDeliveryId);
  };
  return bus;
}
