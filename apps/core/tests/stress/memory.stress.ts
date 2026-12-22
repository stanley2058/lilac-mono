import { test } from "bun:test";
import type { FakeDiscord } from "../e2e/harness/fake-discord";
import { BOUNDS, reportTo, withLane, type Finding, type Lane, type Verdict } from "./harness/audit";
import { poll } from "./harness/core";
import { withDiscord } from "./harness/discord";
import { check } from "./harness/known";
import { Template, seedTurn } from "./harness/seed";
import { agentRuns } from "./harness/tools";

const FULL = process.env.LILAC_STRESS_TIER === "full";
const HOUR_MS = 60 * 60 * 1000;
/** Core looks for threads to summarize this long after its start, then every ten minutes. */
const FIRST_SUMMARIES_MS = 10_000;

const SUMMARIES = { conversation: { thread: { summarization: { enabled: true } } } };

/** "Discussion of how to deploy the server to production", and the word for "deploy" in it. */
const CHINESE_TITLE = "部署伺服器到正式環境的流程討論";
const CHINESE_WORD = "部署";

function summary(title: string): string {
  return JSON.stringify({
    entries: [
      {
        startOrdinal: 0,
        title,
        brief: "",
        topics: [],
        retrievalHints: [],
        aboutness: {
          domains: [],
          situations: [],
          complaintTargets: [],
          entities: [],
          userWouldAskForThisAs: [],
        },
        importance: "medium",
        importanceReasons: [],
      },
    ],
  });
}

function indexed(lane: Lane): Set<string> {
  return lane.core.read(
    "discord-search.db",
    (db) =>
      new Set(
        db
          .query<{ message_id: string }, []>("SELECT message_id FROM discord_search_messages")
          .all()
          .map((row) => row.message_id),
      ),
  );
}

/** Stores a Discord message that nobody has to answer. */
async function say(lane: Lane, discord: FakeDiscord, content: string): Promise<void> {
  const { id } = discord.userMessage({ channelId: discord.channel("main"), content });
  if (!(await poll(() => indexed(lane).has(id), 10_000)))
    throw new Error("Core did not store a Discord message");
}

test("Discord messages while a long native thread is active", async () => {
  const id = "index-while-active";
  const turns = FULL ? 20 : 6;
  const findings = await withDiscord(id, {}, async (lane, discord, findings) => {
    const { core } = lane;
    const thread = await lane.session.createThread("Long thread");
    await seedTurn(lane, thread);
    const template = await Template.record(core, () => seedTurn(lane, thread));
    const report = reportTo(findings);
    lane.restartMs = BOUNDS.seededStartMs;
    await lane.stop(report);
    await template.extend(thread, 800);
    await lane.start(report);
    await discord.identifiedClient();
    const observed = await lane.observe({
      id,
      // Messages come for as long as the turns take, so this only bounds what 10,000 of them store.
      payloadBytes: 1024 * 1024,
      action: async (found) => {
        const { workspace } = core.layout;
        const done = `${workspace}/done`;
        const search = `until [ -e ${done} ]; do tools conversation.thread.search --query=lantern; done > /dev/null`;
        const searches = agentRuns(lane, `${id}-search`, search);
        const sent: string[] = [];
        let active = true;
        const messages = (async () => {
          while (active) {
            const content = `Message ${sent.length}`;
            sent.push(discord.userMessage({ channelId: discord.channel("main"), content }).id);
            // test-wait-justification: people do not write all their messages at once
            await Bun.sleep(25);
          }
        })();
        try {
          for (let turn = 0; turn < turns; turn++) await seedTurn(lane, thread);
        } finally {
          active = false;
          await Bun.write(done, "");
        }
        await messages;
        await searches;
        const missing = () => {
          const stored = indexed(lane);
          return sent.filter((message) => !stored.has(message)).length;
        };
        await poll(() => missing() === 0, 10_000);
        if (missing())
          found("LOSS", `${missing()} of ${sent.length} Discord messages are not stored`);
        return true;
      },
    });
    findings.push(...observed.findings);
  });
  check(id, findings);
});

/** Stores threads that have been quiet long enough for a summary, while Core is stopped. */
async function quietThreads(lane: Lane, count: number, findings: Finding[]): Promise<void> {
  const template = await Template.record(lane.core, async () =>
    seedTurn(lane, await lane.session.createThread("Old thread")),
  );
  await lane.stop(reportTo(findings));
  await template.copy(count, { ageMs: 2 * HOUR_MS });
}

const TITLES = ["Lantern migration", CHINESE_TITLE];

/** What an agent finds, or the error it gets. */
async function search(lane: Lane, id: string, input: unknown): Promise<string> {
  await Bun.write(`${lane.core.layout.workspace}/search.json`, JSON.stringify(input));
  return agentRuns(lane, id, "tools conversation.thread.search --input=@search.json");
}

test("searches for old threads by their summaries", async () => {
  const seeding: Finding[] = [];
  const closed = await withLane("search", { config: SUMMARIES }, async (lane) => {
    await quietThreads(lane, TITLES.length, seeding);
    let summaries = 0;
    lane.core.model.script("seed", () => ({ text: summary(TITLES[summaries++ % TITLES.length]!) }));
    await lane.start(reportTo(seeding));
    const finds = async (id: string, query: string, title: string, verdict: Verdict) => {
      const found = await search(lane, `${id}-search`, { query });
      return found.includes(title) ? [] : [{ verdict, detail: `${query} finds ${found}` }];
    };
    const observe = async (id: string, action: () => Promise<Finding[]>) => {
      const found: Finding[] = [];
      const { findings } = await lane.observe({
        id,
        payloadBytes: 0,
        action: async () => {
          found.push(...(await action()));
          return true;
        },
      });
      check(id, [...findings, ...found]);
    };
    await observe("search", async () => {
      await poll(() => summaries >= TITLES.length, FIRST_SUMMARIES_MS + 20_000);
      return finds("search", "lantern", TITLES[0]!, "LOSS");
    });
    await observe("chinese-search", () =>
      finds("chinese-search", CHINESE_WORD, CHINESE_TITLE, "LOSS"),
    );
    await observe("bad-search", async () => {
      await search(lane, "bad-search", { query: "lantern\u0000" });
      return finds("bad-search-after", "lantern", TITLES[0]!, "POISON");
    });
  });
  check("search-close", [...seeding, ...closed]);
});

test("summary replies without text", async () => {
  const id = "empty-summary";
  const findings = await withLane(id, { config: SUMMARIES }, async (lane, findings) => {
    const { core } = lane;
    await quietThreads(lane, 3, findings);
    core.model.script("seed", () => ({ text: "", cutOff: true }));
    await lane.start(reportTo(findings));
    const exits = () => poll(() => core.exitCode !== null, FIRST_SUMMARIES_MS + 20_000);
    const observed = await lane.observe({
      id,
      payloadBytes: 0,
      action: async () => !(await exits()),
    });
    findings.push(...observed.findings);
    if (observed.findings.length && (await exits()))
      reportTo(findings)("POISON", `Core exited again ${FIRST_SUMMARIES_MS} ms after its start`);
  });
  check(id, findings);
});

test("the first search of a large history", async () => {
  const id = "first-discovery";
  const messages = FULL ? 200_000 : 50_000;
  const findings = await withDiscord(id, {}, async (lane, discord, findings) => {
    await say(lane, discord, "The first message");
    const template = await Template.record(lane.core, () => say(lane, discord, "Did it finish?"));
    const report = reportTo(findings);
    lane.restartMs = BOUNDS.seededStartMs;
    await lane.stop(report);
    await template.copy(messages);
    await lane.start(report);
    for (const turn of [id, `${id}-again`, `${id}-after`]) {
      const observed = await lane.observe({
        id: turn,
        payloadBytes: messages * 100,
        action: async (found) => {
          const output = await agentRuns(lane, turn, "tools discovery.search --query=finish");
          if (!output.includes("Did it finish?")) found("LOSS", `the search got ${output}`);
          return true;
        },
      });
      findings.push(...observed.findings);
    }
  });
  check(id, findings);
});
