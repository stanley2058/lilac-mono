import Redis from "ioredis";
import { RecordedChooser } from "../engine/decisions";
import { SimulatedProcess } from "../engine/process";
import { Simulation, type Generation } from "../engine/simulation";
import { SimulatedRedis } from "../models/redis";
import { createSimulatedRedisClient, RETRIES_MS } from "../models/redis-client";
import { PlayedClient, type ClientPlayed } from "./client-play";
import { clientScript, type Step } from "./client-script";
import { CuttingProxy } from "./cutting-proxy";

const STEP_MS = 100;

/** How long each step lasts in virtual time. */
function durationOf({ kind }: Step): number {
  return kind === "wait-for-give-up" ? RETRIES_MS + STEP_MS : STEP_MS;
}

/** The time from a step to the first one after it that ends what it began. */
function until(steps: readonly Step[], from: number, ends: readonly Step["kind"][]): number {
  const end = steps.findIndex(({ kind }, index) => index > from && ends.includes(kind));
  const lasting = steps.slice(from, end < 0 ? undefined : end);
  const total = lasting.reduce((sum, step) => sum + durationOf(step), 0);
  return end < 0 ? total + 60_000 : total + 1;
}

/** A simulated client with its Redis, in a simulation where nothing else happens. */
export async function connectSimulatedClient() {
  const simulation = new Simulation(new RecordedChooser({}), {
    events: 20_000,
    eventsPerInstant: 1_000,
    virtualMs: 60 * 60_000,
  });
  const server = new SimulatedRedis(simulation);
  let started: Generation | undefined;
  const process = new SimulatedProcess(simulation, "client", (generation) => {
    started = generation;
  });
  process.startAfter(0);
  const pass = async (ms: number): Promise<void> => {
    const end = simulation.uniqueId("step");
    simulation.schedule({ id: end, at: simulation.now + ms, owner: undefined, run() {} });
    while ((await simulation.step(started ? [started] : [])) !== end);
  };
  await pass(1);
  const generation = started!;
  const redis = createSimulatedRedisClient({ generation, server, label: (id) => id, resend: true });
  return { redis, server, generation, pass, [Symbol.dispose]: () => process.reclaim() };
}

export async function playSimulatedClient(steps: readonly Step[]): Promise<ClientPlayed> {
  using connected = await connectSimulatedClient();
  const { redis, server, generation, pass } = connected;
  const client = new PlayedClient(redis, "client");
  for (const [index, step] of steps.entries()) {
    switch (step.kind) {
      case "send":
        client.send(step);
        break;
      case "hold": {
        const ms = until(steps, index, ["release", "cut"]);
        generation.stall(step.direction === "sends" ? ">" : "<", ms);
        break;
      }
      case "cut":
        generation.cutOff("redis", until(steps, index, ["reopen"]), RETRIES_MS);
        break;
      case "disconnect":
        client.writer.disconnect();
        client.reader.disconnect();
        break;
      default:
    }
    await pass(durationOf(step));
  }
  const entries = server.keyspace.stream(client.log)?.entries ?? [];
  return client.played(entries.map(({ id, fields }) => [id, Object.entries(fields).flat()]));
}

/** Waits without a clock: each look at Redis takes a turn. */
async function reached(direct: Redis, condition: () => boolean | Promise<boolean>): Promise<void> {
  while (!(await condition())) await direct.ping();
}

/** The same with ioredis, a proxy, and Redis. */
export async function playRealClient(
  steps: readonly Step[],
  direct: Redis,
  url: string,
): Promise<ClientPlayed> {
  const target = new URL(url);
  const proxy = new CuttingProxy(target);
  await proxy.open();
  const prefix = `test:redis-client:${crypto.randomUUID()}`;
  const through = new URL(url);
  through.port = String(proxy.port);
  // 21 attempts then take 0.4 s and not 10.5 s. How many there are stays the default.
  const writer = new Redis(through.toString(), { retryStrategy: () => 20 });
  const client = new PlayedClient(writer, prefix);
  const clients = [client.writer, client.reader];
  for (const each of clients) each.on("error", () => {});
  let held: string | undefined;
  let connected = true;
  let logged = 0;

  const stored = async (): Promise<number> => await direct.xlen(client.log);
  const settle = async (step: Step): Promise<void> => {
    if (!connected || held === "sends") return;
    if (held === undefined) {
      await reached(direct, () => client.waiting === 0);
      logged = await stored();
      await reached(direct, () => client.entriesRead >= logged);
      return;
    }
    if (step.kind !== "send") return;
    if (step.command === "transaction")
      await reached(direct, async () => (await direct.zscore(client.members, step.name)) !== null);
    if (step.command !== "append" && step.command !== "script") return;
    logged += 1;
    await reached(direct, async () => (await stored()) >= logged);
  };

  try {
    await reached(direct, () => clients.every(({ status }) => status === "ready"));
    for (const step of steps) {
      switch (step.kind) {
        case "send":
          client.send(step);
          break;
        case "hold":
          held = step.direction;
          proxy.hold(step.direction);
          break;
        case "release":
          held = undefined;
          proxy.release();
          break;
        case "cut":
          held = undefined;
          connected = false;
          await proxy.cut();
          await reached(direct, () => clients.every(({ status }) => status === "reconnecting"));
          break;
        case "wait-for-give-up":
          await reached(direct, () => client.waiting === 0 && client.failedReads > 0);
          break;
        case "reopen":
          await proxy.open();
          connected = true;
          await reached(direct, () => clients.every(({ status }) => status === "ready"));
          break;
        case "disconnect":
          for (const each of clients) each.disconnect();
          await reached(
            direct,
            () => !connected || clients.every(({ status }) => status === "end"),
          );
          connected = false;
          break;
      }
      await settle(step);
    }
    // A command that fails does it within the turn in which its connection ends.
    await direct.ping();
    return client.played(await direct.xrange(client.log, "-", "+"));
  } finally {
    for (const each of clients) each.disconnect();
    if (connected || steps.at(-1)?.kind !== "cut") await proxy.cut().catch(() => {});
    await direct.del(client.log, client.members, `${prefix}:last`);
  }
}

export type ClientDifference = { readonly seed: number; readonly text: string };

/** Gives each seed to both, several at a time because the real one mostly waits. */
export async function compareClients(input: {
  readonly url: string;
  readonly seeds: readonly number[];
  readonly parallel: number;
}): Promise<readonly ClientDifference[]> {
  const differences: ClientDifference[] = [];
  const seeds = [...input.seeds];
  await Promise.all(
    Array.from({ length: input.parallel }, async () => {
      const direct = new Redis(input.url, { lazyConnect: true, retryStrategy: () => null });
      try {
        await direct.connect();
        for (let seed = seeds.shift(); seed !== undefined; seed = seeds.shift()) {
          const steps = clientScript(seed);
          const model = JSON.stringify(await playSimulatedClient(steps), null, 1);
          const real = JSON.stringify(await playRealClient(steps, direct, input.url), null, 1);
          if (model === real) continue;
          const script = steps.map((step) => JSON.stringify(step)).join("\n");
          differences.push({ seed, text: `${script}\nmodel: ${model}\nioredis: ${real}` });
        }
      } finally {
        direct.disconnect();
      }
    }),
  );
  return differences.toSorted((left, right) => left.seed - right.seed);
}
