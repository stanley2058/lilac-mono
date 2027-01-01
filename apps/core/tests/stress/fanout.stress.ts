import { afterAll, beforeAll, test } from "bun:test";
import type { ModelView } from "../e2e/harness";
import { Lane, reportTo, withLane, type Finding, type Outcome, type Report } from "./harness/audit";
import { poll } from "./harness/core";
import { withDiscord } from "./harness/discord";
import { crash, start, stop } from "./harness/faults";
import { check } from "./harness/known";
import { HISTORY, growth } from "./harness/ladder";
import { payload, verify } from "./harness/payload";
import { Template } from "./harness/seed";
import { agentRuns } from "./harness/tools";
import { ended, readRun, startRuns, type Run } from "./harness/workflow";

const KIB = 1024;
const FULL = process.env.LILAC_STRESS_TIER === "full";
/** What the audit allows an agent to store for each child: its request, its transcript, and its events. */
const AGENT_BYTES = 8 * KIB;
const SUBSCRIBER_POOL_CAP = 384;

let lane: Lane;
beforeAll(async () => {
  lane = await Lane.open("fanout");
}, 90_000);

afterAll(async () => {
  if (lane) check("close", await lane.close());
}, 120_000);

function numberIn(model: ModelView): string {
  // After a restart, the last user message is a note from Core.
  return /#(\S+)/u.exec(model.userTexts.join("\n"))?.[1] ?? "none";
}

type Fanout = {
  readonly id: string;
  readonly runs?: number;
  /** Agents in each run, 64 at a time. */
  readonly agents: number;
  /** How long the model takes to answer. */
  readonly answerMs?: number;
  /** What each prompt holds besides its number. */
  readonly promptBytes?: number;
  readonly budgetMs?: number;
  /** Runs once half of the agents have asked the model. */
  readonly fault?: (own: Lane, report: Report) => Promise<void>;
};

/** Every agent of every run has to be asked once, and its answer has to come back in its place. */
async function fanout(own: Lane, fan: Fanout) {
  const { id, runs = 1, agents, answerMs = 0, promptBytes = 0, budgetMs = 120_000 } = fan;
  const { model } = own.core;
  const asked = new Set<string>();
  const answered = new Map<string, number>();
  const again = new Set<string>();
  let faultAt = Infinity;
  const tag = model.script(`${id}-child`, async (_request, view) => {
    const number = numberIn(view);
    asked.add(number);
    // A crash can come between an answer and its record.
    if (answered.has(number) && answered.get(number)! < faultAt - 1_000) again.add(number);
    // test-wait-justification: the pause is the model's own speed, which is what the case tests
    if (answerMs) await Bun.sleep(answerMs);
    answered.set(number, performance.now());
    return { text: `answer ${number}` };
  });
  const body = `
    const filler = ".".repeat(${promptBytes});
    return pipeline(
      Array.from({ length: ${agents} }, (_, index) => index),
      (index) => agent("${tag} #" + args.run + "-" + index + " " + filler, { profile: "restricted" }),
      { concurrency: 64 },
    );`;
  return own.observe({
    id,
    payloadBytes: runs * agents * (AGENT_BYTES + promptBytes),
    action: async (report) => {
      const started = await startRuns(own, { name: id, body }, runs);
      if (fan.fault) {
        await poll(() => asked.size >= (runs * agents) / 2, budgetMs);
        faultAt = performance.now();
        await fan.fault(own, report);
      }
      const results = await ended(own, started, budgetMs);
      for (const { state, detail, result } of results) {
        if (state === "failed") report("FAILED", `a run ended with: ${detail}`);
        if (!["succeeded", "failed"].includes(state)) report("STUCK", `a run is still ${state}`);
        if (state !== "succeeded") continue;
        const answers = result as string[];
        const run = /answer (\d+)-/u.exec(answers[0] ?? "")?.[1];
        const wrong = answers.findIndex((answer, index) => answer !== `answer ${run}-${index}`);
        if (answers.length !== agents || wrong !== -1)
          report("CORRUPT", `${answers.length} of ${agents} answers, first wrong ${wrong}`);
      }
      if (again.size) report("REPEAT", `${again.size} agents ran again after they had answered`);
      return results.every(({ state }) => state === "succeeded" || state === "failed");
    },
  });
}

test("a workflow with many agents", async () => {
  const id = "many-agents";
  const findings: Finding[] = [];
  let before: Outcome | undefined;
  for (const agents of FULL ? [125, 250, 500] : [50, 100, 200]) {
    const outcome = await fanout(lane, { id: `${id}-${agents}`, agents });
    findings.push(...outcome.findings, ...growth("for the agents", before, outcome));
    before = outcome;
  }
  check(id, findings);
});

test("many threads that answer at once", async () => {
  const id = "many-threads";
  // One client may have 64 calls open, and each thread that it follows is one.
  const threads = 30;
  const bytes = (FULL ? 128 : 64) * KIB;
  const sent = Array.from({ length: threads }, (_, index) => payload("paragraphs", bytes, index));
  const tag = lane.core.model.script(id, (_request, model) => ({
    text: sent[Number(numberIn(model))]!.text,
    pace: { delta: 256, durationMs: 5_000 },
  }));
  const { findings } = await lane.observe({
    id,
    payloadBytes: threads * bytes,
    action: async (report) => {
      const stores = await Promise.all(
        sent.map(async (_, index) => {
          const thread = await lane.session.createThread(`${id} ${index}`);
          const store = lane.session.watch(thread);
          await lane.session.send(thread, `${tag} #${index}`);
          return { thread, store };
        }),
      );
      const running = () => lane.core.model.forScenario(id).length === threads;
      await poll(running, 30_000);
      // The answer to a small message must not wait for all the text that the others get.
      await lane.checkCanary(report);
      for (const [index, { thread, store }] of stores.entries()) {
        const settled = (turns: readonly { state?: string }[]) => turns[0]?.state === "complete";
        await lane.session.waitForTurns(store, settled, "the end", 300_000);
        const text = (await lane.answer(thread, 0)) ?? "";
        for (const { verdict, detail } of verify(sent[index]!, text))
          report(verdict, `thread ${index}: ${detail}`);
      }
      return true;
    },
  });
  check(id, findings);
});

test("many triggers that are due at once", async () => {
  const id = "many-triggers";
  // More than the 64 runs that may be active.
  const triggers = FULL ? 200 : 80;
  const { findings } = await lane.observe({
    id,
    payloadBytes: triggers * AGENT_BYTES,
    action: async (report) => {
      const program = { name: id, body: "return args.run;" };
      const due = Date.now() + triggers * 500;
      const started = await startRuns(lane, program, triggers, due);
      const results = await ended(lane, started, 60_000);
      const ran = new Set(results.map(({ result }) => result));
      if (ran.size !== triggers) report("LOSS", `${ran.size} of ${triggers} triggers ran`);
      if (results.length > ran.size)
        report("REPEAT", `${results.length} runs for ${ran.size} triggers`);
      return true;
    },
  });
  check(id, findings);
});

test("many children of one request", async () => {
  const id = "many-children";
  const children = 20;
  const sent = payload("lines", children * 8 * KIB);
  const lines = sent.text.split("\n");
  const size = Math.ceil(lines.length / children);
  const child = lane.core.model.script(`${id}-child`, (_request, model) => {
    const from = Number(numberIn(model)) * size;
    return { text: lines.slice(from, from + size).join("\n") };
  });
  let seen = "";
  const { findings } = await lane.run({
    id,
    payloadBytes: children * AGENT_BYTES + sent.text.length,
    expected: { text: "done", records: 0 },
    modelCalls: 2,
    script: (_request, model) => {
      if (model.step === 0)
        return {
          toolCalls: Array.from({ length: children }, (_, index) => ({
            name: "subagent_delegate",
            args: { task: `${child} #${index}`, title: `Child ${index}`, mode: "sync" },
          })),
        };
      seen = model.lastToolResults
        .map(({ output }) => (JSON.parse(output) as { finalText?: string }).finalText)
        .join("\n");
      return { text: "done" };
    },
  });
  check(id, [...findings, ...verify(sent, seen)]);
});

/** A case that leaves runs or connections behind, so it gets a Core of its own. */
function fanoutTest(
  name: string,
  id: string,
  use: (own: Lane) => Promise<readonly Finding[]>,
): void {
  test.concurrent(name, async () => {
    const findings = await withLane(id, {}, async (own, findings) => {
      findings.push(...(await use(own)));
    });
    check(id, findings);
  });
}

fanoutTest("three wide workflows at once", "wide-workflows", async (own) => {
  // Other people keep using Core meanwhile.
  const fault = (busy: Lane, report: Report) => busy.checkCanary(report);
  const fan = { id: "wide-workflows", runs: 3, agents: 64, answerMs: 3_000, fault };
  return (await fanout(own, fan)).findings;
});

test.concurrent("mentions while agents hold every connection", async () => {
  const id = "full-pool-mentions";
  // Together they are the 64 runs that may be active, and hold most of the connections. Core needs the rest
  // for itself.
  const wideRuns = 5;
  const singleRuns = 59;
  const channels = ["one", "two", "three", "four"];
  // Bun sends 256 requests at once and lets the others wait, so most agents would not reach the model.
  const env = { BUN_CONFIG_MAX_HTTP_REQUESTS: "4096" };
  const findings = await withDiscord(id, { channels, env }, async (own, discord, findings) => {
    const { model } = own.core;
    const asked = new Set<string>();
    const release = Promise.withResolvers<void>();
    const child = model.script(`${id}-child`, async (_request, view) => {
      asked.add(numberIn(view));
      await release.promise;
      return { text: "done" };
    });
    const greeting = "Hello from the bot.";
    const mention = model.script(`${id}-mention`, () => ({ text: greeting }));
    const agents = (name: string, count: number) => ({
      name,
      body: `return pipeline(
        Array.from({ length: ${count} }, (_, index) => index),
        (index) => agent("${child} #${name}-" + args.run + "-" + index, { profile: "restricted" }),
        { concurrency: 64 },
      );`,
    });
    const outcome = await own.observe({
      id,
      payloadBytes: (wideRuns * 64 + singleRuns) * AGENT_BYTES,
      action: async (report) => {
        // Agents that start at once fail together and leave connections free, so the last ones come alone.
        const runs = await startRuns(own, agents("wide", 64), wideRuns);
        await poll(() => asked.size === wideRuns * 64, 240_000);
        const single = await startRuns(own, agents("single", 1), singleRuns);
        const lacksConnection = ({ id: run, state, detail }: Run) =>
          single.includes(run) &&
          state === "failed" &&
          Boolean(detail?.includes("acquire a Redis delivery"));
        const isRefused = () => single.some((run) => lacksConnection(readRun(own, run)));
        const hasNoneLeft = async () => {
          const clients = String(await own.core.redis.client("LIST"));
          // A connection in use waits for events. One that reads for a group can also be busy with an event, but
          // starts to read again every second.
          const used =
            clients.match(/ idle=[01] .* cmd=xreadgroup | flags=\w*b\w* .* cmd=xread /gu) ?? [];
          return used.length >= SUBSCRIBER_POOL_CAP;
        };
        if (!(await poll(isRefused, 30_000)) || !(await poll(hasNoneLeft, 10_000)))
          throw new Error("The agents left connections free");

        for (const name of channels)
          discord.userMessage({
            channelId: discord.channel(name),
            mentionBot: true,
            content: `${mention} Hello`,
          });
        const accepted = () =>
          own.core.read("request-delivery.db", (db) =>
            Number(
              db
                .query<{ count: number }, []>(
                  `SELECT count(DISTINCT request_id) AS count FROM request_delivery_records
                    WHERE request_id LIKE 'discord:%' AND accepted_at IS NOT NULL`,
                )
                .get()?.count,
            ),
          );
        if (!(await poll(() => accepted() === channels.length, 10_000)))
          throw new Error("Core did not accept the mentions");
        // The bus gives up on a delivery after about 15 s of retries.
        await poll(() => own.core.exitCode !== null, 20_000);
        release.resolve();
        const answers = (name: string) =>
          discord
            .botMessages(discord.channel(name))
            .filter(({ embeds, content }) => !embeds.length && content.includes(greeting)).length;
        await poll(
          () => own.core.exitCode !== null || channels.every((name) => answers(name) > 0),
          30_000,
        );
        const results = await ended(own, [...runs, ...single], 240_000);
        for (const run of results) {
          if (run.state !== "succeeded" && !lacksConnection(run))
            report("FAILED", `a run is ${run.state}: ${run.detail}`);
        }
        const missing = channels.filter((name) => answers(name) === 0);
        if (missing.length) report("LOSS", `no answer in ${missing.join(", ")}`);
        const repeated = channels.filter((name) => answers(name) > 1);
        if (repeated.length) report("REPEAT", `more than one answer in ${repeated.join(", ")}`);
        return true;
      },
    });
    findings.push(...outcome.findings);
  });
  check(id, findings);
});

fanoutTest("large prompts at once", "large-prompts", async (own) => {
  const fan = { id: "large-prompts", agents: 40, promptBytes: 300_000 };
  return (await fanout(own, fan)).findings;
});

fanoutTest("prompts of the largest size", "largest-prompts", async (own) => {
  // Together they are over the 16 MiB that one message of a run may have.
  const fan = { id: "largest-prompts", agents: 20, promptBytes: 999_000 };
  return (await fanout(own, fan)).findings;
});

fanoutTest("a crash in the middle of a workflow", "crash-workflow", async (own) => {
  const fault = async (crashed: Lane, report: Report) => {
    await crash(crashed.core, report);
    await crashed.reconnect();
  };
  // An event that Core had claimed when it crashed comes back after its lease of 60 s.
  const fan = { id: "crash-workflow", agents: 64, answerMs: 500, budgetMs: 90_000, fault };
  return (await fanout(own, fan)).findings;
});

/** Core ends while an agent answers. The agent has to go on from there, and not repeat its command. */
function resumedAgentTest(
  name: string,
  id: string,
  restart: (core: Lane["core"], report: Report) => Promise<void>,
): void {
  fanoutTest(name, id, async (own) => {
    const effects = Bun.file(`${own.core.layout.workspace}/${id}.txt`);
    let restarted = false;
    const tag = own.core.model.script(`${id}-child`, async (request) => {
      if (!request.messages.some((message) => message.role === "tool"))
        return { toolCalls: [{ name: "bash", args: { command: `echo ran >> ${id}.txt` } }] };
      // test-wait-justification: the answer has to be on its way for as long as Core takes to end
      if (!restarted) await Bun.sleep(10_000);
      return { text: "done" };
    });
    const answering = () => own.core.model.forScenario(`${id}-child`).length === 2;
    const { findings } = await own.observe({
      id,
      payloadBytes: AGENT_BYTES,
      action: async (report) => {
        const body = `return agent("${tag} go", { profile: "full" });`;
        const runs = await startRuns(own, { name: id, body });
        await poll(answering, 30_000);
        restarted = true;
        await restart(own.core, report);
        await own.reconnect();
        const [run] = await ended(own, runs, 15_000);
        if (run?.result !== "done") report("LOSS", `the run is ${run?.state}: ${run?.detail}`);
        const ran = (await effects.text()).trim().split("\n").length;
        if (ran > 1) report("REPEAT", `the command ran ${ran} times`);
        return true;
      },
    });
    return findings;
  });
}

resumedAgentTest("a crash while an agent of a workflow answers", "crash-agent", crash);

resumedAgentTest(
  "a stop while an agent of a workflow answers",
  "stop-agent",
  async (core, report) => {
    await stop(core, report);
    await start(core, report);
  },
);

fanoutTest("a pause after many operations", "pause-workflow", async (own) => {
  const id = "pause-workflow";
  const { model } = own.core;
  // Each agent works until it is stopped.
  const tag = model.script(`${id}-child`, async () => {
    // test-wait-justification: the pause is the model's own speed, which is what the case tests
    await Bun.sleep(500);
    return { toolCalls: [{ name: "bash", args: { command: "true" } }] };
  });
  const asked = () => model.forScenario(`${id}-child`).length;
  const body = `
    for (let index = 0; index < 1100; index++) await phase("step " + index, async () => index);
    return parallel([agent("${tag} #1", { profile: "full" }), agent("${tag} #2", { profile: "full" })]);`;
  const { findings } = await own.observe({
    id,
    payloadBytes: 1_100 * KIB,
    action: async (report) => {
      const [run] = await startRuns(own, { name: id, body });
      await poll(() => asked() >= 4, 60_000);
      await agentRuns(own, `${id}-pause`, `tools workflow.run.pause '${run}'`);
      // An answer that is on its way may still lead to one more request of each agent.
      const before = asked() + 2;
      // test-wait-justification: the case checks that nothing more happens, which has no signal
      await Bun.sleep(5_000);
      if (asked() > before)
        report("LEAK", `the agents of a paused run made ${asked() - before} more model calls`);
      await agentRuns(own, `${id}-cancel`, `tools workflow.run.cancel '${run}'`);
      const [{ state } = { state: "gone" }] = await ended(own, [run!], 30_000);
      if (state !== "cancelled") report("STUCK", `a cancelled run is ${state}`);
      return true;
    },
  });
  return findings;
});

fanoutTest("a child whose provider fails with a long message", "long-child-error", async (own) => {
  const id = "long-child-error";
  const child = own.core.model.script(`${id}-child`, () => ({
    fault: { kind: "error", status: 400, message: "M".repeat(20_000) },
  }));
  const { findings } = await own.run({
    id,
    expected: { text: "done", records: 0 },
    modelCalls: 2,
    budgetMs: 20_000,
    script: (_request, model) =>
      model.step === 0
        ? {
            toolCalls: [
              {
                name: "subagent_delegate",
                args: { task: `${child} go`, title: "Child", mode: "sync" },
              },
            ],
          }
        : { text: "done" },
  });
  return findings;
});

fanoutTest("a workflow after many old requests", "agents-after-history", async (own) => {
  const id = "agents-after-history";
  const findings: Finding[] = [];
  const report = reportTo(findings);
  const tag = own.core.model.script("seed", () => ({ text: "An old answer." }));
  const template = await Template.record(own.core, async () => {
    const thread = await own.session.createThread("Old thread");
    const store = own.session.watch(thread);
    await own.session.send(thread, `${tag} An old question.`);
    await own.session.settled(store, 1);
  });
  let before: Outcome | undefined;
  let stored = 0;
  for (const count of FULL ? [2_500, 5_000, 10_000] : [1_000, 2_000, 4_000]) {
    await own.stop(report);
    await template.copy(count - stored);
    stored = count;
    await own.start(report);
    const outcome = await fanout(own, { id: `${id}-${count}`, agents: 32 });
    findings.push(...outcome.findings, ...growth("for 32 agents", before, outcome, HISTORY));
    before = outcome;
  }
  for (const { verdict, detail } of findings) console.log(`  ${verdict}: ${detail}`);
  return findings;
});
