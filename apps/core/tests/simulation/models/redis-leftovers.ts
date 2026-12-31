import { managedRedisGroupId } from "@stanley2058/lilac-event-bus";
import { DEAD_LETTER_INDEX, MANAGED_PREFIX, type SimulatedRedis } from "./redis";
import type { RedisKeyspace } from "./redis-commands";
import {
  compareStreamIds,
  parseStreamId,
  type ConsumerGroup,
  type SimulatedStream,
} from "./redis-streams";

/** What differs between two runs of one case. */
const IDENTITY = /(?:[0-9a-f]{8}-[0-9a-f-]{27}:?)+$/u;
/** `DEFAULT_INDEX_MAX_LEN` in redis-event-dead-letter.ts. */
const DEAD_LETTERS = 10_000;
const OWNER = ":subscription-owner:";
const REGISTRY = ":subscription-owners:v1";
const CLAIM = ":request-publication-claim:";
/** What Redis remembers of a publication until Core confirms it. */
const MARKER = ":request-publication:";
const OUTPUT = ":out.req.";

export type LeftoverOptions = {
  /**
   * Topics that may keep settled entries: those that production never trims, or "all" when the last events can be
   * those of a Core that ended before it trimmed.
   */
  readonly keptTopics?: readonly string[] | "all";
  /** Consumers that may stay without an owner, or those that no registration names. */
  readonly keptConsumers?: ReadonlySet<string> | "unregistered";
  /** Whether the receipt of a request may stay until it expires. */
  readonly keepsReceipt?: (requestDeliveryId: string) => boolean;
};

type Group = { readonly stream: string; readonly name: string; readonly group: ConsumerGroup };

/**
 * What a settled system has left in Redis and will not remove by itself, so that Redis would fill up over months.
 * Empty when all is well. Something that goes within seconds can still show, so ask again until nothing does.
 *
 * It looks for entries that every group has settled, pending entries and state of managed delivery that nobody
 * works on, consumers and groups without an owner, receipts and claims that nobody will take back, keys without
 * the expiry that production gives them, and keys that production is not known to write.
 */
export function leftovers(redis: SimulatedRedis, options: LeftoverOptions = {}): string[] {
  const { keyspace } = redis;
  const keys = keyspace.keys();
  const groups = keys.flatMap((stream): Group[] => {
    if (keyspace.typeOf(stream) !== "stream") return [];
    return [...keyspace.stream(stream)!.groups].map(([name, group]) => ({ stream, name, group }));
  });
  const { keptTopics = [], keptConsumers } = options;
  const isKept = (key: string): boolean =>
    keptTopics === "all" || keptTopics.some((topic) => redis.streamKey(topic) === key);
  const byId = new Map(
    groups.map((group) => [managedRedisGroupId(group.stream, group.name), group]),
  );
  return [
    ...groups.flatMap((group) => [
      ...openEntries(keyspace, group),
      ...abandonedConsumers(keyspace, group)
        .filter(({ name, isRegistered }) =>
          keptConsumers === "unregistered" ? isRegistered : !keptConsumers?.has(name),
        )
        .map(() => `${group.stream} has a consumer of ${group.name} without an owner`),
    ]),
    ...keys.flatMap((key) => {
      if (key.startsWith(`${MANAGED_PREFIX}:`)) return managedState(keyspace, key, byId);
      if (key === DEAD_LETTER_INDEX) return deadLetters(redis);
      if (key.includes(OUTPUT)) return needsExpiry(keyspace, key);
      if (keyspace.typeOf(key) === "stream")
        return isKept(key) ? [] : longStream(keyspace, key, keyspace.stream(key)!);
      if (key.endsWith(REGISTRY)) return registrations(keyspace, key, groups);
      if (/:dead-letter:v3:(?:record|evidence):/u.test(key) || key.includes(OWNER))
        return needsExpiry(keyspace, key);
      if (key.includes(CLAIM)) return needsExpiry(keyspace, key);
      if (key.includes(MARKER))
        return options.keepsReceipt?.(key.split(MARKER)[1]!)
          ? needsExpiry(keyspace, key)
          : ["a receipt of a publication is not confirmed"];
      return [`${key} is not known to the check`];
    }),
  ];
}

function needsExpiry(keyspace: RedisKeyspace, key: string): string[] {
  return keyspace.expiresAt(key) === undefined
    ? [`${key.replace(IDENTITY, "")} never expires`]
    : [];
}

/** An entry that an operator has to look at stays pending. */
function openEntries(keyspace: RedisKeyspace, { stream, name, group }: Group): string[] {
  const state = `${MANAGED_PREFIX}:${managedRedisGroupId(stream, name)}:message:`;
  return group.pending
    .filter(({ id }) => keyspace.hash(`${state}${id}`)?.get("state") !== "parked-manual")
    .map(({ id }) => `${stream} ${id} is pending in ${name}`);
}

/** Maintenance removes a consumer without pending entries, some seconds after its owner has expired. */
function abandonedConsumers(
  keyspace: RedisKeyspace,
  { stream, name, group }: Group,
): { readonly name: string; readonly isRegistered: boolean }[] {
  const owners = new Map<string, string>();
  for (const [registration, owner] of keyspace.hash(`${stream}${REGISTRY}`) ?? [])
    owners.set(registration, owner);
  return [...group.consumers]
    .filter((consumer) => !group.pending.some((entry) => entry.consumer === consumer))
    .flatMap((consumer) => {
      const owner = [...owners].find(([registration]) => {
        const [ownedGroup, ownedConsumer] = JSON.parse(registration) as [string, string];
        return ownedGroup === name && ownedConsumer === consumer;
      })?.[1];
      const isRegistered = owner !== undefined;
      return isRegistered && keyspace.typeOf(owner) !== undefined
        ? []
        : [{ name: consumer, isRegistered }];
    });
}

function registrations(
  keyspace: RedisKeyspace,
  key: string,
  groups: readonly Group[],
): readonly string[] {
  return [...(keyspace.hash(key) ?? [])].flatMap(([registration, owner]) => {
    if (keyspace.typeOf(owner) !== undefined) return [];
    const [name, consumer] = JSON.parse(registration) as [string, string];
    const group = groups.find((each) => key === `${each.stream}${REGISTRY}` && each.name === name);
    const works = group?.group.pending.some((entry) => entry.consumer === consumer);
    return works ? [] : [`${key} has a consumer of ${name} that is gone`];
  });
}

/** TRIM_ACKNOWLEDGED_PREFIX_SCRIPT keeps the entry at its watermark. */
function longStream(
  keyspace: RedisKeyspace,
  key: string,
  { entries, groups }: SimulatedStream,
): readonly string[] {
  if (keyspace.expiresAt(key) !== undefined || entries.length === 0) return [];
  if (groups.size === 0) return [`${key} has no group, so nothing trims it`];
  const watermark = [...groups.values()]
    .map(({ pending, lastDelivered }) =>
      pending[0] === undefined ? lastDelivered : parseStreamId(pending[0].id),
    )
    .reduce((least, id) => (compareStreamIds(id, least) < 0 ? id : least));
  const settled = entries.filter(({ id }) => compareStreamIds(parseStreamId(id), watermark) < 0);
  return settled.length === 0 ? [] : [`${key} keeps ${settled.length} settled entries`];
}

function managedState(
  keyspace: RedisKeyspace,
  key: string,
  groups: ReadonlyMap<string, Group>,
): readonly string[] {
  const [groupId, kind, id] = key.slice(MANAGED_PREFIX.length + 1).split(":") as [
    string,
    string,
    string | undefined,
  ];
  const group = groups.get(groupId);
  if (!group) return ["managed delivery has state of a group that is gone"];
  const pending = new Set(group.group.pending.map((entry) => entry.id));
  switch (kind) {
    case "message":
      return pending.has(id!)
        ? []
        : [`${group.stream} has state of an entry that ${group.name} has settled`];
    case "due":
    case "lease":
    case "terminal": {
      const members = keyspace.run("ZRANGE", [key, "0", "-1"]) as string[];
      return members
        .filter((member) => !pending.has(member))
        .map(() => `${group.stream} has a settled entry of ${group.name} in ${kind}`);
    }
    case "pel-cursor":
      return [];
    default:
      return [`${key} is not known to the check`];
  }
}

function deadLetters(redis: SimulatedRedis): readonly string[] {
  const count = redis.deadLetters().length;
  return count > DEAD_LETTERS ? [`${count} dead letters are in the index`] : [];
}
