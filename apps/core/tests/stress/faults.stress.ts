import { Database } from "bun:sqlite";
import { afterAll, beforeAll, test } from "bun:test";
import path from "node:path";
import { BOUNDS, Lane, withLane } from "./harness/audit";
import { poll } from "./harness/core";
import { askOnDiscord, withDiscord } from "./harness/discord";
import { handsOutPiece, replyRequested, start, work } from "./harness/faults";
import { check } from "./harness/known";
import { payload } from "./harness/payload";

const MIB = 1024 * 1024;

let lane: Lane;
beforeAll(async () => {
  lane = await Lane.open("faults");
}, 90_000);

afterAll(async () => {
  if (lane) check("close", await lane.close());
}, 120_000);

test("slow Redis", async () => {
  const id = "slow-redis";
  const { findings } = await lane.run({
    ...work(id, 2_000),
    modelCalls: 2,
    budgetMs: 120_000,
    fault: async (core) => {
      core.redisProxy.delayReplies(150);
      await replyRequested(core, id);
      // test-wait-justification: Redis stays slow for the whole paced reply and a while longer
      await Bun.sleep(10_000);
      core.redisProxy.delayReplies(0);
    },
  });
  check(id, findings);
});

test("a Redis connection breaks with a piece of the reply on it", async () => {
  const id = "lost-redis-reply";
  const { findings } = await lane.run({
    ...work(id, 3_000),
    fault: (core) => core.redisProxy.onReply(handsOutPiece, "cut"),
  });
  check(id, findings);
});

test("Redis restarts while the model has the request", async () => {
  const id = "redis-restart";
  const gate = lane.core.model.hold(id);
  const { findings } = await lane.run({
    ...work(id, 0),
    fault: async (core) => {
      await gate.reached;
      await core.redisServer.stop();
      // test-wait-justification: an outage lasts for a time, not until an event
      await Bun.sleep(3_000);
      await core.redisServer.start();
      gate.release();
    },
  });
  check(id, findings);
});

test("another process reads the native database during a reply", async () => {
  const id = "slow-backup";
  const { findings } = await lane.run({
    ...work(id, 5_000),
    fault: async (core) => {
      await replyRequested(core, id);
      using backup = new Database(path.join(core.dataDir, "native-surface.db"), {
        readonly: true,
      });
      backup.run("BEGIN");
      backup.query("SELECT COUNT(*) FROM native_records").get();
      // test-wait-justification: Core gives up on a locked database after 10 s
      await Bun.sleep(12_000);
      backup.run("COMMIT");
    },
  });
  check(id, findings);
});

test("the disk is full during a turn, then has space again", async () => {
  const id = "full-disk";
  const findings = await withLane(id, { diskBytes: 64 * MIB }, async (own, found) => {
    const disk = own.core.disk!;
    let free: (() => Promise<void>) | undefined;
    const stress = work(id, 1_000);
    const observed = await own.run({
      ...stress,
      // Neither step can be saved, so both are repeated.
      modelCalls: 4,
      mayFail: true,
      restart: true,
      script: async (request, model) => {
        free ??= await disk.fill();
        return stress.script(request, model);
      },
      fault: async (core, report) => {
        await poll(() => core.model.forScenario(id).length > 0, 10_000);
        // test-wait-justification: the disk stays full for a time, as it does until someone acts
        await Bun.sleep(5_000);
        await free?.();
        if (core.exitCode === null) return;
        report("EXIT", `Core exited with ${core.exitCode}: ${await core.log()}`);
        await start(core, report);
      },
    });
    found.push(...observed.findings);
  });
  check(id, findings);
});

test("a large provider error", async () => {
  const id = "large-provider-error";
  const message = payload("lines", 1 * MIB).text;
  const { findings } = await lane.run({
    id,
    payloadBytes: Buffer.byteLength(message),
    modelCalls: 1,
    mayFail: true,
    restart: true,
    script: () => ({ fault: { kind: "error", status: 400, message } }),
  });
  check(id, findings);
});

test("Discord refuses connections while two sessions work", async () => {
  const id = "discord-outage";
  const channels = ["main", "other"];
  const findings = await withDiscord(id, { channels }, async (lane, discord, findings, rest) => {
    const { core } = lane;
    const answers = { main: "The command has ended.", other: `${"A word. ".repeat(200)}The end.` };
    const tag = core.model.script(id, (_request, model) => {
      if (model.lastUserText.includes("again")) return { text: "Still here." };
      if (model.lastUserText.includes("talk"))
        return { text: answers.other, pace: { delta: 16, durationMs: 9_000 } };
      return model.step === 0
        ? { text: "Working.", toolCalls: [{ name: "bash", args: { command: "sleep 8" } }] }
        : { text: answers.main };
    });
    const messages = (channel: string) => discord.botMessages(discord.channel(channel));
    const previews = (channel: string, text: string) =>
      messages(channel).some(({ embeds }) => embeds[0]?.description?.includes(text));
    const posted = (channel: string, text: string) =>
      messages(channel).some(({ content, embeds }) => !embeds.length && content.includes(text));
    const observed = await lane.observe({
      id,
      payloadBytes: answers.other.length,
      action: async (report) => {
        for (const [channel, task] of [
          ["main", "wait"],
          ["other", "talk"],
        ] as const) {
          const content = `${tag} ${task}`;
          discord.userMessage({ channelId: discord.channel(channel), content, mentionBot: true });
        }
        const visible = () => previews("main", "Working.") && previews("other", "A word.");
        if (!(await poll(visible, 30_000))) throw new Error("Discord did not show both answers");
        await rest.refuse(6_000);
        const left = await core.unhandled(BOUNDS.idleMs);
        if (left) report("STUCK", left);
        for (const [channel, answer] of Object.entries(answers))
          if (!(await poll(() => posted(channel, answer), 10_000)))
            report("LOSS", `the answer in ${channel} was not posted`);
        return core.exitCode === null;
      },
      aftermath: async (report) => {
        await askOnDiscord(discord, { content: `${tag} again` }, "Still here.").catch(
          (error: Error) => report("POISON", error.message),
        );
      },
    });
    findings.push(...observed.findings);
  });
  check(id, findings);
});
