import {
  RedisEventDeadLetter,
  type RawDeliveryAction,
  type RawDeliveryHandler,
  type RequestPublicationClaim,
  type SubscriptionOptions,
} from "@stanley2058/lilac-event-bus";
import { SeededChooser, seededRandom } from "../engine/decisions";
import { SimulatedProcess } from "../engine/process";
import {
  Simulation,
  SimulationStopped,
  simulatedUuid,
  type Generation,
} from "../engine/simulation";
import { connectSimulatedBus, type SimulatedRawBus } from "../models/raw-bus";
import type { RedisAnswer, RedisServer } from "../models/redis";
import { redisOutages } from "../models/redis-client";
import type { RedisReply } from "../models/redis-commands";

const WORK_TOPIC = "work.items";
const TOPICS = ["cmd.request", WORK_TOPIC, WORK_TOPIC, "evt.adapter"];
const OUTPUT_TOPIC = "out.req.1";
const GAPS = [0, 0, 5, 300, 1_100, 10_000, 31_000, 61_000];
/** Around the heartbeat (15 s) and the lease (60 s). */
const HANDLER_TIMES = [0, 0, 0, 400, 16_000, 70_000];
const RATES = {
  crash: [0, 0, 0.002, 0.01, 0.05],
  net: [0, 0, 0.01, 0.04],
  send: [0, 0, 0.01, 0.05],
  reply: [0, 0, 0.01, 0.05],
  late: [0, 0, 0.02],
  order: [0, 0.2],
  unsent: [0, 0.5],
  outage: [0, 0, 0.005, 0.02],
  pause: [0, 0, 0, 0.005],
  stall: [0, 0, 0, 0.005],
};

export type ParityServer = RedisServer & {
  readonly drained?: () => Promise<void>;
  /** When a key goes, in virtual time. */
  readonly expiry: (key: string) => number | undefined;
};
export type Played = {
  /** Each command with its answer, each delivery and each outcome that a caller saw. */
  readonly trace: readonly string[];
  /** Every key that is left in the end, with its value. */
  readonly state: readonly string[];
};

type Wanted = {
  readonly name: string;
  readonly topic: string;
  readonly options: SubscriptionOptions;
};
type Running = { readonly wanted: Wanted; readonly stop: () => Promise<string> };
type Core = {
  readonly process: SimulatedProcess;
  readonly wanted: Wanted[];
  readonly running: Running[];
  life?: { readonly generation: Generation; readonly raw: SimulatedRawBus };
};

function pick<T>(random: () => number, from: readonly T[]): T {
  return from[Math.floor(random() * from.length)]!;
}

/** What a handler does with one attempt depends only on the case and on that attempt. */
function actionFor(random: () => number, stubborn: boolean): RawDeliveryAction | "throw" {
  const failure = { kind: "handler-error", errorTag: "Synthetic", errorMessage: "é" } as const;
  // Without cases that fail almost always, no entry would use up its attempts.
  if (stubborn && random() < 0.9) return { disposition: "retry", failure };
  const drawn = random();
  if (drawn < 0.5) return { disposition: "commit" };
  if (drawn < 0.82) return { disposition: "retry", failure };
  if (drawn < 0.88) return { disposition: "park-pending" };
  if (drawn < 0.95) return { disposition: "dead-letter", reason: failure };
  return drawn < 0.98 ? { disposition: "stop" } : "throw";
}

function subscription(random: () => number, index: number): Wanted {
  const batch = pick(random, [undefined, undefined, { maxWaitMs: 5_000 }, { maxWaitMs: 200 }]);
  const topic = pick(random, TOPICS);
  if (random() < 0.15) {
    const offset = pick(random, [undefined, { type: "begin" }, { type: "now" }] as const);
    const options = { mode: "tail", offset, batch } as const;
    return { name: `tail-${index}`, topic: pick(random, [topic, OUTPUT_TOPIC]), options };
  }
  const mode = pick(random, ["work", "work", "fanout"] as const);
  const ordered = random() < 0.3;
  const ephemeral = random() < 0.2;
  const subscriptionId = `${pick(random, ["a", "a", "b"])}${ordered ? "-ordered" : ""}`;
  const startFrom = pick(random, [undefined, "beginning", "beginning"] as const);
  const options = { mode, subscriptionId, startFrom, ordered, ephemeral, batch };
  return { name: `${mode}-${subscriptionId}-${index}`, topic, options };
}

/**
 * Runs the case of a seed. Two instances of Core share the server. What happens, and what fails, depends on the
 * seed and on the answers of the server alone, so two servers that behave alike give the same result.
 */
export async function play(
  seed: number,
  steps: number,
  connect: (simulation: Simulation) => ParityServer,
): Promise<Played> {
  const simulation = new Simulation(new SeededChooser(seed, RATES), {
    events: 200_000,
    eventsPerInstant: 5_000,
    virtualMs: 24 * 60 * 60_000,
  });
  const server = connect(simulation);
  const random = seededRandom(seed);
  let published = 0;
  let subscriptions = 0;
  const claims: RequestPublicationClaim[] = [];
  const streamIds: string[] = ["1-0"];

  const attempt = (generation: Generation, label: string, work: () => Promise<unknown>): void =>
    generation.task(label, async () => {
      try {
        generation.note(`${label} = ${JSON.stringify((await work()) ?? null)}`);
      } catch (error) {
        generation.note(`${label} threw ${error instanceof Error ? error.message : String(error)}`);
      }
    });

  const start = (core: Core, wanted: Wanted): void => {
    const { generation, raw } = core.life!;
    const handler: RawDeliveryHandler = async (message, context) => {
      const attempts = context.mode === "tail" ? 1 : context.attempt;
      const delivery = `${wanted.name} ${message.id} attempt ${attempts}`;
      const own = seededRandom(Number(Bun.hash.crc32(`${seed} ${delivery}`)));
      generation.note(`handles ${delivery}`);
      const takes = pick(own, HANDLER_TIMES);
      if (takes > 0) await Bun.sleep(takes);
      const action = actionFor(own, seed % 4 === 0);
      generation.note(`ends ${delivery}: ${action === "throw" ? action : action.disposition}`);
      if (action === "throw") throw new Error("Synthetic defect");
      return action;
    };
    const deadLetter = new RedisEventDeadLetter({
      redis: raw.redis,
      encryptionKey: new Uint8Array(32),
    });
    attempt(generation, `subscribe(${wanted.name})`, async () => {
      const started = await raw.bus.subscribe(wanted.topic, wanted.options, handler, {
        deadLetter,
      });
      if (started.isErr()) return `${started.error.message}: ${String(started.error.cause)}`;
      const { done, stop } = started.value;
      core.running.push({
        wanted,
        async stop() {
          const stopped = await stop();
          return stopped.isErr()
            ? `${stopped.error.message}: ${String(stopped.error.cause)}`
            : "ok";
        },
      });
      attempt(generation, `done(${wanted.name})`, async () => {
        const ended = await done;
        return ended.isErr() ? `${ended.error.name}: ${ended.error.message}` : "ok";
      });
      return "ok";
    });
  };

  const cores = ["left", "right"].map((name): Core => {
    const process = new SimulatedProcess(
      simulation,
      name,
      (generation) => {
        core.running.length = 0;
        generation.task("boot", () => {
          const raw = connectSimulatedBus({ generation, redis: server, resend: seed % 3 === 0 });
          core.life = { generation, raw };
          for (const wanted of core.wanted) start(core, wanted);
          return Promise.resolve();
        });
      },
      redisOutages(true),
    );
    const core: Core = { process, wanted: [], running: [] };
    process.startAfter(0);
    return core;
  });

  const publish = async (raw: SimulatedRawBus, topic: string): Promise<unknown> => {
    published += 1;
    const type = "synthetic";
    const headers = published % 2 === 0 ? { index: String(published) } : undefined;
    const key = published % 3 === 0 ? "key" : undefined;
    const data = { index: published, text: "ü".repeat(published % 5 === 0 ? 1_500 : 1) };
    return raw.bus.publish({ topic, type, data }, { topic, type, headers, key });
  };

  const publication = (raw: SimulatedRawBus): readonly [string, () => Promise<unknown>] => {
    const claim = claims.length > 0 ? pick(random, claims) : undefined;
    const action = claim ? pick(random, ["acquire", "append", "append", "confirm", "abandon"]) : "";
    const topic = "cmd.request";
    const message = { topic, type: "claimed", data: { published } };
    switch (action) {
      case "append":
        return [
          "append",
          async () => {
            const outcome = await raw.bus.publishClaimedRequest(message, message, claim!);
            if (outcome.status === "published") streamIds.push(outcome.receipt.id);
            return outcome;
          },
        ];
      case "confirm": {
        const id = random() < 0.8 ? streamIds.at(-1)! : streamIds[0]!;
        return ["confirm", () => raw.bus.confirmRequestPublication(claim!, id)];
      }
      case "abandon":
        return ["abandon", () => raw.bus.abandonRequestPublicationClaim(claim!)];
      default:
        return [
          "acquire",
          async () => {
            const id = simulatedUuid(pick(random, ["first", "second"]));
            const acquired = await raw.bus.acquireRequestPublicationClaim(id);
            if (acquired.status === "acquired") claims.push(acquired.claim);
            return acquired.status;
          },
        ];
    }
  };

  const topicOperation = (raw: SimulatedRawBus): readonly [string, () => Promise<unknown>] => {
    const topic = pick(random, [...TOPICS, OUTPUT_TOPIC]);
    const id = pick(random, streamIds);
    switch (Math.floor(random() * 3)) {
      case 0:
        return ["watermark", () => raw.bus.watermark(topic)];
      case 1:
        return ["trim", () => raw.bus.trimBeforeCheckpoint(topic, id, 2)];
      default: {
        const offset = pick(random, [{ type: "begin" }, { type: "cursor", cursor: id }] as const);
        return ["fetch", () => raw.bus.fetch(topic, { offset, limit: pick(random, [1, 50]) })];
      }
    }
  };

  const act = (): void => {
    const core = pick(random, cores);
    if (!core.process.generation || !core.life) return;
    const { generation, raw } = core.life;
    const drawn = random();
    if (drawn < 0.4) {
      const topic = pick(random, [...TOPICS, OUTPUT_TOPIC]);
      attempt(generation, `publish(${topic})`, () => publish(raw, topic));
      return;
    }
    if (drawn < 0.6 || core.wanted.length === 0) {
      subscriptions += 1;
      const wanted = subscription(random, subscriptions);
      core.wanted.push(wanted);
      start(core, wanted);
      return;
    }
    if (drawn < 0.7) {
      const [running] = core.running.splice(Math.floor(random() * core.running.length), 1);
      if (!running) return;
      core.wanted.splice(core.wanted.indexOf(running.wanted), 1);
      attempt(generation, `stop(${running.wanted.name})`, running.stop);
      return;
    }
    if (drawn < 0.73) {
      core.wanted.length = 0;
      core.life = undefined;
      attempt(generation, "close", () => raw.bus.close());
      return;
    }
    if (drawn < 0.76) {
      core.process.restart();
      return;
    }
    const [label, work] = drawn < 0.9 ? publication(raw) : topicOperation(raw);
    attempt(generation, label, work);
  };

  /** Runs everything that happens before some virtual time has passed. */
  const pass = async (label: string, ms: number, then: () => void): Promise<void> => {
    simulation.schedule({ id: label, at: simulation.now + ms, owner: undefined, run: then });
    for (;;) {
      const generations = cores.flatMap(({ process }) => process.generation ?? []);
      const event = await simulation.step(generations);
      await server.drained?.();
      if (event === undefined || event === label) return;
      for (const { process } of cores) {
        process.crashAround(event);
        process.disturbAround(event);
      }
    }
  };

  try {
    for (let step = 1; step <= steps; step += 1)
      await pass(`step ${step}`, pick(random, GAPS), act);
    simulation.stopFaults();
    await pass("the end", 65_000, () => {});
    return { trace: simulation.trace, state: await persisted(server) };
  } catch (error) {
    // A bus that closes during an outage leaves a subscription that was starting without an end.
    if (isStuck(error)) return { trace: simulation.trace, state: await persisted(server) };
    const last = simulation.trace.slice(-5).join("\n");
    throw new Error(`Seed ${seed} could not run to its end after:\n${last}`, { cause: error });
  } finally {
    for (const { process } of cores) process.reclaim();
  }
}

function isStuck(error: unknown): boolean {
  if (!(error instanceof SimulationStopped) || error.outcome.kind !== "violation") return false;
  return error.outcome.violation.invariant === "progress";
}

const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gu;

async function persisted(server: ParityServer): Promise<readonly string[]> {
  const connection = { name: "reader" };
  const command = async (...sent: readonly [string, ...string[]]): Promise<unknown> => {
    const answered = Promise.withResolvers<RedisAnswer>();
    server.receive(connection, [sent], ([answer]) => answered.resolve(answer!));
    const answer = await answered.promise;
    if ("error" in answer) throw answer.error;
    const { value } = answer;
    return value !== null && typeof value === "object" && "text" in value ? value.text : value;
  };
  const keys: string[] = [];
  let cursor = "0";
  do {
    const [next, page] = (await command(
      "SCAN",
      cursor,
      "MATCH",
      "lilac:event-bus:*",
      "COUNT",
      "500",
    )) as [string, string[]];
    cursor = next;
    keys.push(...page);
  } while (cursor !== "0");

  const valueOf = async (key: string): Promise<unknown> => {
    switch (await command("TYPE", key)) {
      case "string":
        return command("GET", key);
      case "zset":
        return command("ZRANGE", key, "0", "-1", "WITHSCORES");
      case "hash": {
        const flat = (await command("HGETALL", key)) as string[];
        return flat.map((text, at) => (at % 2 === 0 ? `${text}=${flat[at + 1]}` : "")).toSorted();
      }
      default: {
        const groups = (await command("XINFO", "GROUPS", key)) as RedisReply[][];
        const pending = groups.map(
          (group) =>
            command("XPENDING", key, String(group[1]), "-", "+", "1000") as Promise<unknown[][]>,
        );
        return {
          entries: await command("XRANGE", key, "-", "+"),
          // The rest counts entries that were read, for reports that production does not use.
          groups: groups.map((group) => group.slice(0, 8)),
          pending: (await Promise.all(pending)).map((entries) =>
            entries.map(([id, consumer, , deliveries]) => [id, consumer, deliveries]),
          ),
        };
      }
    }
  };
  const lines: string[] = [];
  for (const key of keys.toSorted()) {
    const text = JSON.stringify(await valueOf(key))
      .replaceAll(UUID, "uuid")
      // The ciphertext of a dead letter has a random nonce.
      .replaceAll(/(nonce|authTag|ciphertext)(\\*":\\*")[^"\\]*/gu, "$1$2");
    lines.push(`${key.replaceAll(UUID, "uuid")} until ${server.expiry(key) ?? "ever"} ${text}`);
  }
  return lines;
}
