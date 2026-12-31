import {
  managedRedisPhysicalGroup,
  type EventDeadLetterRecord,
} from "@stanley2058/lilac-event-bus";
import { Result, type Result as ResultType } from "better-result";

/** Gives a message a request although its event could not be routed. */
export type SettleUnroutedEvent = (cursor: string) => Promise<ResultType<void, Error>>;

export type DiscordEventDeadLetters = {
  attach(settle: SettleUnroutedEvent): void;
  /** Runs before the bus stores the dead letter, and again if Core ends in between. An error keeps the entry. */
  settle(record: EventDeadLetterRecord): Promise<ResultType<void, Error>>;
};

export function adapterSubscriptionId(routerSubscriptionId: string): string {
  return `${routerSubscriptionId}:adapter`;
}

/** Settles the messages whose events the bus stops delivering to the router. */
export function createDiscordEventDeadLetters(input: {
  readonly routerSubscriptionId: string;
}): DiscordEventDeadLetters {
  const routerGroup = managedRedisPhysicalGroup(
    "fanout",
    adapterSubscriptionId(input.routerSubscriptionId),
  );
  const router = Promise.withResolvers<SettleUnroutedEvent>();
  return {
    attach: router.resolve,
    async settle({ source, delivery, reason }) {
      const isUnrouted =
        source.topic === "evt.adapter" &&
        delivery.kind === "managed-v2" &&
        delivery.physicalGroup === routerGroup &&
        reason.kind === "attempts-exhausted";
      if (!isUnrouted) return Result.ok(undefined);
      return (await router.promise)(source.cursor);
    },
  };
}

/** A fetch begins after its cursor. */
export function cursorBefore(cursor: string): string {
  const [time = "0", sequence = "0"] = cursor.split("-");
  if (sequence !== "0") return `${time}-${BigInt(sequence) - 1n}`;
  return `${BigInt(time) - 1n}-18446744073709551615`;
}
