import path from "node:path";
import { Database } from "bun:sqlite";
import { afterAll, expect, test } from "bun:test";
import {
  CITATION_INPUT_LIMIT,
  expandAssistantCitations,
  referenceHref,
  serializeCitation,
} from "@stanley2058/lilac-client-protocol";
import { previousRelease } from "../e2e/harness/previous-release";
import { FakeDiscord } from "../e2e/harness/fake-discord";
import { BOUNDS, Lane, reportTo, withLane, type Finding, type StressCase } from "./harness/audit";
import { REPO_ROOT, poll, type StressOptions } from "./harness/core";
import { askOnDiscord, withDiscord } from "./harness/discord";
import { check } from "./harness/known";
import { HISTORY, growth, type Work } from "./harness/ladder";
import { payload, verify } from "./harness/payload";
import { Template, seedTurn } from "./harness/seed";

const KIB = 1024;
const FULL = process.env.LILAC_STRESS_TIER === "full";
const MAINTENANCE_MS = 60_000;

function smallTurn(id: string, thread?: string): StressCase {
  const expected = payload("paragraphs", 4 * KIB);
  return {
    id,
    expected,
    thread,
    modelCalls: 2,
    script: (_request, model) =>
      model.step === 0
        ? { toolCalls: [{ name: "bash", args: { command: "echo done" } }] }
        : { text: expected.text },
  };
}

/** These stay open so that one wait covers a maintenance cycle in all of them. */
const grown: { id: string; lane: Lane }[] = [];
const fakes: FakeDiscord[] = [];

/** Runs the same small turn while history that has nothing to do with it doubles. */
async function history(
  id: string,
  sizes: readonly number[],
  options: StressOptions,
  seed: (lane: Lane) => Promise<(count: number) => Promise<void>>,
): Promise<Lane> {
  const findings: Finding[] = [];
  const report = reportTo(findings);
  const lane = await Lane.open(id, options);
  lane.restartMs = BOUNDS.seededStartMs;
  grown.push({ id, lane });
  const add = await seed(lane);
  let stored = 0;
  let before: { start: Work; turn: Work } | undefined;
  for (const size of sizes) {
    await lane.stop(report);
    await add(size - stored);
    stored = size;
    await lane.start(report);
    if (lane.dead) break;
    const start = await lane.core.work();
    console.log(
      `${id}/${size}: ready after ${Math.round(lane.core.startMs)} ms, ${((start.instructions ?? 0) / 1e9).toFixed(1)} G instructions`,
    );
    const turn = await lane.run(smallTurn(`${id}-${size}`));
    findings.push(
      ...turn.findings,
      ...growth("to start", before?.start, start),
      ...growth("for a small turn", before?.turn, turn, HISTORY),
    );
    before = { start, turn };
  }
  for (const { verdict, detail } of findings) console.log(`  ${verdict}: ${detail}`);
  check(id, findings);
  return lane;
}

test("many old threads", async () => {
  await history(
    "old-threads",
    FULL ? [5_000, 10_000, 20_000] : [4_000, 8_000, 16_000],
    {},
    async (lane) => {
      const template = await Template.record(lane.core, async () =>
        seedTurn(lane, await lane.session.createThread("Old thread")),
      );
      return (count) => template.copy(count);
    },
  );
});

test("one thread with many old turns", async () => {
  let thread = "";
  const lane = await history("old-turns", [250, 500, 1_000], {}, async (lane) => {
    thread = await lane.session.createThread("Long thread");
    await seedTurn(lane, thread);
    const template = await Template.record(lane.core, () => seedTurn(lane, thread));
    return (count) => template.extend(thread, count);
  });
  const id = "turn-in-long-thread";
  // The model gets the whole history again, and each old turn holds about 1 KiB of it.
  const payloadBytes = 1_000 * KIB;
  check(id, (await lane.run({ ...smallTurn(id, thread), payloadBytes })).findings);
});

test("many old Discord messages", async () => {
  const discord = new FakeDiscord(["main"]).start();
  fakes.push(discord);
  const options = {
    config: { surface: { discord: discord.coreConfig() } },
    env: discord.coreEnv(),
  };
  await history(
    "old-messages",
    FULL ? [25_000, 50_000, 100_000] : [5_000, 10_000, 20_000],
    options,
    async (lane) => {
      const say = async (content: string) => {
        const { id } = discord.userMessage({ channelId: discord.channel("main"), content });
        const stored = () =>
          lane.core.read("discord-search.db", (db) =>
            db.query("SELECT 1 FROM discord_search_messages WHERE message_id=?").get(id),
          ) !== null;
        if (!(await poll(stored, 10_000))) throw new Error("Core did not store a Discord message");
      };
      await discord.identifiedClient();
      await say("The first message");
      const template = await Template.record(lane.core, () =>
        say("Did the lantern migration finish?"),
      );
      return (count) => template.copy(count);
    },
  );
});

test("one maintenance cycle over old state", async () => {
  const results = await Promise.all(
    grown.map(async ({ id, lane }) => {
      const maintenance = `${id}-maintenance`;
      const { findings } = await lane.observe({
        id: maintenance,
        payloadBytes: 0,
        action: async () => {
          // test-wait-justification: Core runs maintenance once a minute and offers no trigger
          await Bun.sleep(MAINTENANCE_MS + 5_000);
          return true;
        },
      });
      return { maintenance, findings: [...findings, ...(await lane.close())] };
    }),
  );
  grown.length = 0;
  expect(results).not.toBeEmpty();
  for (const { maintenance, findings } of results) check(maintenance, findings);
});

afterAll(async () => {
  for (const { lane } of grown) await lane.close();
  for (const fake of fakes) await fake.stop();
}, 60_000);

test("state that the previous release wrote", async () => {
  const id = "previous-release";
  const { root } = await previousRelease();
  const findings = await withLane(id, { root }, async (lane, findings) => {
    const thread = await lane.session.createThread("Long thread");
    await seedTurn(lane, thread);
    const turns = await Template.record(lane.core, () => seedTurn(lane, thread));
    const threads = await Template.record(lane.core, async () =>
      seedTurn(lane, await lane.session.createThread("Old thread")),
    );
    const report = reportTo(findings);
    await lane.stop(report);
    await turns.extend(thread, 100);
    await threads.copy(FULL ? 10_000 : 2_000);
    lane.core.root = REPO_ROOT;
    await lane.start(report);
    console.log(`${id}: ready after ${Math.round(lane.core.startMs)} ms`);
    for (const stress of [smallTurn("after-upgrade"), smallTurn("long-after-upgrade", thread)])
      findings.push(...(await lane.run({ ...stress, restart: true })).findings);
  });
  check(id, findings);
});

test("a Discord thread whose transcript competes with native turns", async () => {
  const id = "retention";
  const config = { agent: { transcriptRetention: { maxRequests: 20 } } };
  const findings = await withDiscord(id, { config }, async (lane, discord, findings) => {
    const { core } = lane;
    const thread = await lane.session.createThread("Native history");
    for (let turn = 0; turn < 20; turn++) await seedTurn(lane, thread);
    const records = payload("lines", 2 * KIB);
    await Bun.write(`${core.layout.workspace}/records.txt`, records.text);
    const tag = core.model.script(id, (_request, model) => {
      if (model.lastUserText.includes("second question")) return { text: "second answer" };
      return model.step === 0
        ? { toolCalls: [{ name: "bash", args: { command: "cat records.txt" } }] }
        : { text: "first answer" };
    });
    const observed = await lane.observe({
      id,
      payloadBytes: Buffer.byteLength(records.text),
      action: async (found) => {
        const content = `${tag} first question`;
        const { id: replyTo } = await askOnDiscord(discord, { content }, "first answer");
        await askOnDiscord(discord, { content: "second question", replyTo }, "second answer");
        const seen = core.model.forScenario(id).at(-1)!.request.messages;
        const outputs = seen.flatMap((message) =>
          message.role === "tool" ? [message.output] : [],
        );
        for (const { verdict, detail } of verify(records, outputs.join("\n")))
          found(verdict, `tool output of the first turn: ${detail}`);
        return true;
      },
    });
    findings.push(...observed.findings);
  });
  check(id, findings);
});

test("a direct message answered with empty lines", async () => {
  const id = "blank-dm-answer";
  const findings = await withLane(id, {}, async (lane, findings) => {
    const { threads } = await lane.session.rpc.bootstrap.get({});
    const thread = threads.items.find(({ kind }) => kind === "dm")!.id;
    const observed = await lane.run({
      id,
      thread,
      expected: { text: "\n\n", records: 0 },
      modelCalls: 1,
      budgetMs: 10_000,
      restart: true,
      script: () => ({ text: "\n\n" }),
    });
    findings.push(...observed.findings);
  });
  check(id, findings);
});

test("an accepted message that cannot be published", async () => {
  const id = "refused-input";
  const findings = await withLane(id, {}, async (lane, findings) => {
    const report = reportTo(findings);
    const thread = await lane.session.createThread(id);
    const tag = lane.core.model.script(id, () => ({ text: "An answer." }));
    const edit = (file: string, sql: string, ...values: string[]) => {
      const db = new Database(path.join(lane.core.dataDir, file));
      try {
        db.run("PRAGMA foreign_keys = ON");
        expect(db.query(sql).run(...values).changes).toBe(1);
      } finally {
        db.close();
      }
    };
    await lane.ask(thread, `${tag} first`, 10_000);
    // Core accepts a message whose quotes just fit, and only then adds the conversation it links to.
    const quote = serializeCitation({
      version: 1,
      threadId: thread,
      messageId: "quoted",
      text: "A quote.",
      start: 0,
      end: 8,
      prefix: "",
      suffix: "",
    });
    const link = `[first](${referenceHref({ surface: "native", sessionId: thread })})`;
    const second = `${tag} second ${link} ${quote} `;
    const room = CITATION_INPUT_LIMIT - expandAssistantCitations(second).length;
    await lane.ask(thread, second + "x".repeat(room), 10_000).catch(({ message }: Error) => {
      report("STUCK", message);
    });
    await lane.stop(report);
    // A Core that ended before it settled the message leaves it like this.
    for (const [kind, state] of [
      ["input", "admitted"],
      ["turn", "pending"],
    ] as const)
      edit(
        "native-surface.db",
        "UPDATE native_records SET data_json=json_set(data_json,'$.value.state',?) WHERE kind=? AND thread_id=? AND position=1",
        state,
        kind,
        thread,
      );
    await lane.start(report);
    if (lane.dead) return;
    const store = lane.session.watch(thread);
    const states = () =>
      store.slotIds.map((slotId) => {
        const slot = store.get(slotId);
        return slot?.kind === "ready" ? slot.state : slot?.kind;
      });
    const failed = await poll(() => states().join() === "complete,failed", 10_000);
    if (!failed) report("STUCK", `the turns are ${states().join()} after the restart`);
    await lane.checkCanary(report);
  });
  check(id, findings);
});

for (const length of [512, 513])
  test(`an attachment name of ${length} characters`, async () => {
    const id = `attachment-name-${length}`;
    const findings = await withLane(id, {}, async (lane, findings) => {
      const { workspace } = lane.core.layout;
      await Bun.write(`${workspace}/report.txt`, "report");
      const command = `tools attachment.add_files ${workspace}/report.txt --filenames=${"n".repeat(length)}`;
      const expected = payload("paragraphs", KIB);
      const observed = await lane.run({
        id,
        expected,
        modelCalls: 2,
        budgetMs: 20_000,
        restart: true,
        script: (_request, model) =>
          model.step === 0
            ? { toolCalls: [{ name: "bash", args: { command } }] }
            : { text: expected.text },
      });
      findings.push(...observed.findings);
    });
    check(id, findings);
  });
