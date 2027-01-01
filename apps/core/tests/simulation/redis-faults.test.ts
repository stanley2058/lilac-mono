import { expect, test } from "bun:test";
import { RecordedChooser } from "./engine/decisions";
import { Simulation } from "./engine/simulation";
import { SimulatedRedis, type RedisAnswer, type RedisCommand } from "./models/redis";
import { leftovers } from "./models/redis-leftovers";

const STREAM = "lilac:event-bus:work.items";
const SCRIPT = "return redis.call('SET', KEYS[1], ARGV[1])";
const DIGEST = new Bun.CryptoHasher("sha1").update(SCRIPT).digest("hex");

function server() {
  const simulation = new Simulation(new RecordedChooser({}), {
    events: 100,
    eventsPerInstant: 100,
    virtualMs: 60_000,
  });
  const redis = new SimulatedRedis(simulation);
  redis.keepJournal();
  const send = (...command: RedisCommand): unknown => {
    let answer: RedisAnswer | undefined;
    redis.receive({ name: "test" }, [command], ([first]) => (answer = first));
    if (!answer) return "waits";
    return "error" in answer ? answer.error.message.split(" ")[0] : answer.value;
  };
  const pass = (ms: number): void => simulation.suspend(ms);
  return { redis, send, pass };
}

test("a restart takes the last writes, the scripts and the groups that they made", () => {
  const { redis, send } = server();
  send("SET", "kept", "1");
  send("XADD", STREAM, "1-1", "data", "{}");
  send("EVAL", SCRIPT, "1", "lost", "2");
  send("XGROUP", "CREATE", STREAM, "group", "0", "MKSTREAM");
  expect(send("EVALSHA", DIGEST, "1", "lost", "2")).not.toBe("NOSCRIPT");

  const losses: number[] = [];
  redis.onRestart(({ lost }) => losses.push(lost));
  redis.restart(3, 100);
  expect(losses).toEqual([3]);
  expect(send("GET", "kept")).toBe("1");
  expect(send("GET", "lost")).toBeNull();
  expect(redis.streams.get("work.items")).toHaveLength(1);
  expect(redis.groups("work.items")).toEqual([]);
  expect(send("EVALSHA", DIGEST, "1", "lost", "2")).toBe("NOSCRIPT");

  redis.restart("all", 100);
  expect(redis.keyspace.keys()).toEqual([]);
});

test("a full Redis refuses what needs memory, and still answers and removes", () => {
  const { redis, send } = server();
  send("SET", "key", "1");
  redis.fillUp(1_000);
  expect(send("XADD", STREAM, "*", "data", "{}")).toBe("OOM");
  expect(send("EVAL", SCRIPT, "1", "key", "2")).toBe("OOM");
  expect(send("GET", "key")).toBe("1");
  expect(send("DEL", "key")).toBe(1);
});

test("the revision and the entries stay the same until something changes", () => {
  const { redis, send, pass } = server();
  const { keyspace } = redis;
  const changes = (act: () => unknown): boolean => {
    const before = keyspace.revision;
    act();
    return keyspace.revision !== before;
  };
  const entries = () => redis.streams.get("work.items");
  const readNext = () =>
    send("XREADGROUP", "GROUP", "group", "reader", "COUNT", "1", "STREAMS", STREAM, ">");

  expect(changes(() => send("XGROUP", "CREATE", STREAM, "group", "0", "MKSTREAM"))).toBe(true);
  expect(changes(() => send("XADD", STREAM, "1-1", "data", "{}"))).toBe(true);
  const first = entries();
  expect(changes(readNext)).toBe(true);
  expect(changes(readNext)).toBe(false);
  expect(changes(() => send("GET", "key"))).toBe(false);
  expect(entries()).toBe(first!);
  expect(changes(() => send("XACK", STREAM, "group", "1-1"))).toBe(true);
  send("XADD", STREAM, "2-1", "data", "{}");
  expect(first).toHaveLength(1);
  expect(entries()).toHaveLength(2);
  send("XTRIM", STREAM, "MINID", "=", "2-1");
  expect(entries()?.map(({ id }) => id)).toEqual(["2-1"]);
  expect(changes(() => send("SET", "key", "1"))).toBe(true);
  expect(changes(() => send("SET", "key", "1"))).toBe(false);
  expect(changes(() => send("SET", "key", "2"))).toBe(true);
  expect(changes(() => send("SET", "key", "2", "PX", "50"))).toBe(true);
  send("SET", "key", "1", "PX", "50");
  expect(changes(() => pass(50))).toBe(false);
  expect(changes(() => pass(1))).toBe(true);
});

test("leftovers names what a settled system would keep for ever", () => {
  const { redis, send } = server();
  expect(leftovers(redis)).toEqual([]);
  for (const id of ["1-1", "2-1", "3-1"]) send("XADD", STREAM, id, "data", "{}");
  expect(leftovers(redis)).toEqual([`${STREAM} has no group, so nothing trims it`]);
  expect(leftovers(redis, { keptTopics: ["work.items"] })).toEqual([]);

  send("XGROUP", "CREATE", STREAM, "group", "2-1", "MKSTREAM");
  send("XREADGROUP", "GROUP", "group", "consumer", "COUNT", "1", "STREAMS", STREAM, ">");
  send("SET", "lilac:event-bus:v2:request-publication:request", "1-1");
  send("SET", "unheard-of", "1");
  expect(leftovers(redis)).toEqual([
    `${STREAM} 3-1 is pending in group`,
    "a receipt of a publication is not confirmed",
    `${STREAM} keeps 2 settled entries`,
    "unheard-of is not known to the check",
  ]);
  const keepsReceipt = (): boolean => true;
  expect(leftovers(redis, { keepsReceipt })).toContain(
    "lilac:event-bus:v2:request-publication:request never expires",
  );
  send("SET", "lilac:event-bus:v2:request-publication:request", "1-1", "PX", "1000");
  expect(leftovers(redis, { keepsReceipt }).join()).not.toContain("request-publication");
  send("XACK", STREAM, "group", "3-1");
  expect(leftovers(redis)).toContain(`${STREAM} has a consumer of group without an owner`);
});
