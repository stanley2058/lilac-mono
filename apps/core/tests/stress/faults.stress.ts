import { Database } from "bun:sqlite";
import { afterAll, beforeAll, test } from "bun:test";
import path from "node:path";
import { BOUNDS, Lane, withLane } from "./harness/audit";
import { poll } from "./harness/core";
import { askOnDiscord, withDiscord } from "./harness/discord";
import { answersOn, withGithub } from "./harness/github";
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

test("the reply to the claim on a Discord request is lost", async () => {
  const id = "lost-claim-reply";
  const findings = await withDiscord(id, {}, async (lane, discord, findings) => {
    const { core } = lane;
    const tag = core.model.script(id, () => ({ text: "Here is the answer." }));
    const channelId = discord.channel("main");
    // The harness answers for the model once a case has failed, so the text does not count.
    const answered = () => discord.botMessages(channelId).some(({ embeds }) => !embeds.length);
    const observed = await lane.observe({
      id,
      payloadBytes: 0,
      action: async (report) => {
        // Every reply is still on its way when the claim shows in Redis, so the cut loses the one to it.
        core.redisProxy.delayReplies(500);
        discord.userMessage({ channelId, content: `${tag} hello`, mentionBot: true });
        const claims = () => core.redis.keys("lilac:event-bus:v2:request-publication-claim:*");
        if (!(await poll(async () => (await claims()).length > 0, 20_000)))
          throw new Error("Core did not claim the publication of the request");
        core.redisProxy.disconnect();
        core.redisProxy.delayReplies(0);
        core.redisProxy.reconnect();
        // Longer than the claim lasts, after which another attempt can succeed.
        if (await poll(answered, 45_000)) return true;
        report("LOSS", `no answer in 45 s, and ${core.unfinishedRequests()} unfinished requests`);
        return false;
      },
    });
    findings.push(...observed.findings);
    if (!(await poll(answered, 30_000))) throw new Error("A restart did not recover the request");
  });
  check(id, findings);
});

test("Discord refuses connections while two sessions work", async () => {
  const id = "discord-outage";
  const options = { channels: ["main", "other"], previewsAtOnce: true };
  const findings = await withDiscord(id, options, async (lane, discord, findings, rest) => {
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

const WORDS = (count: number) => Array.from({ length: count }, (_, i) => `word${i}`).join(" ");

/** An answer may be split anywhere, so only its other characters count. */
const withoutSpace = (text: string) => text.replaceAll(/\s/gu, "");

test("Discord answers some calls with an error while it gets an answer", async () => {
  const id = "discord-errors";
  const answer = WORDS(600);
  const options = {
    channels: ["main", "burst"],
    router: { defaultMode: "active" },
    previewsAtOnce: true,
  } as const;
  const findings = await withDiscord(id, options, async (lane, discord, findings, rest) => {
    const { core } = lane;
    const tag = core.model.script(id, (_request, model) => {
      if (model.lastUserText.includes("again")) return { text: "Still here." };
      const asked = model.userTexts.join("\n");
      const parts = asked.match(/part \d+ of a burst/gu)?.length;
      if (!parts) return { text: answer, pace: { delta: 64, durationMs: 5_000 } };
      const leftOut = /(\d+) new messages were left out/u.exec(asked)?.[1] ?? 0;
      return { text: `I got ${parts} parts and miss ${leftOut}.` };
    });
    const began = new Map<string, number>();
    const fails = (what: string) => {
      const at = began.get(what) ?? performance.now();
      began.set(what, at);
      return performance.now() - at < 2_500;
    };
    const unavailable = () => new Response("no healthy upstream", { status: 503 });
    rest.fault = async ({ method, content }, forward) => {
      if (method === "PATCH") return fails("edit") ? unavailable() : await forward();
      if (method !== "POST" || !/word\d/u.test(content)) return await forward();
      if (content.includes("word0 ")) return await forward();
      // Discord stores the second part, but Core does not hear of it.
      if (!content.endsWith("word599")) {
        const stored = await forward();
        return fails("second part") ? unavailable() : stored;
      }
      return fails("last part") ? unavailable() : await forward();
    };
    const observed = await lane.observe({
      id,
      payloadBytes: answer.length,
      action: async (report) => {
        const channelId = discord.channel("main");
        discord.userMessage({ channelId, content: `${tag} talk`, mentionBot: true });
        const posted = () =>
          withoutSpace(
            discord
              .botMessages(channelId)
              .filter(({ embeds }) => !embeds.length)
              .map(({ content }) => content)
              .join(""),
          );
        await poll(() => posted().endsWith("word599"), 45_000);
        if (posted() !== withoutSpace(answer))
          report("LOSS", `Discord got ${posted().length} characters`);
        if (began.size !== 3) report("FAILED", `only failed: ${[...began.keys()].join(", ")}`);
        const burst = discord.channel("burst");
        for (let part = 1; part <= 12; part += 1)
          discord.userMessage({ channelId: burst, content: `${tag} part ${part} of a burst` });
        const told = () =>
          discord.botMessages(burst).find(({ content }) => content.startsWith("I got "))?.content;
        await poll(() => told() !== undefined, 20_000);
        if (told() !== "I got 12 parts and miss 0.") report("LOSS", `the model said: ${told()}`);
        const left = await core.unhandled(BOUNDS.idleMs);
        if (left) report("STUCK", left);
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

test("GitHub answers some calls with an error while it gets an answer", async () => {
  const id = "github-errors";
  const answer = WORDS(20_000);
  const findings = await withGithub(id, async (lane, github, findings, ask) => {
    const { core } = lane;
    const tag = core.model.script(id, () => ({ text: answer }));
    let comments = 0;
    let issueReads = 0;
    github.fault = ({ method, path }, handle) => {
      if (method === "GET" && path.endsWith("/issues/1")) {
        issueReads += 1;
        if (issueReads === 1)
          return Response.json(
            { message: "You have exceeded a secondary rate limit." },
            { status: 403, headers: { "retry-after": "1" } },
          );
      }
      if (method !== "POST" || !path.endsWith("/issues/1/comments")) return handle();
      comments += 1;
      if (comments === 2)
        return Response.json(
          { message: "You have exceeded a secondary rate limit." },
          { status: 403, headers: { "retry-after": "2" } },
        );
      // Three parts, and the second one twice.
      if (comments !== 4) return handle();
      // GitHub stores the last part, but Core does not hear of it.
      handle();
      return Response.json({ message: "Bad gateway" }, { status: 502 });
    };
    const observed = await lane.observe({
      id,
      payloadBytes: answer.length,
      action: async (report) => {
        await ask(`${tag} please look`);
        const posted = () => withoutSpace(answersOn(github).join(""));
        const removed = () => github.calls.some(({ method }) => method === "DELETE");
        await poll(() => posted().endsWith("word19999") && removed(), 45_000);
        if (posted() !== withoutSpace(answer))
          report("LOSS", `GitHub got ${posted().length} characters`);
        if (comments !== 4) report("FAILED", `Core posted ${comments} comments`);
        const left = await core.unhandled(BOUNDS.idleMs);
        if (issueReads < 2) report("FAILED", "Core did not read the issue again");
        if (left) report("STUCK", left);
        return core.exitCode === null;
      },
    });
    findings.push(...observed.findings);
  });
  check(id, findings);
});
