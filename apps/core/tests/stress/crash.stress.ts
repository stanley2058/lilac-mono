import { test } from "bun:test";
import { withinRedisDeadline } from "../../../../packages/event-bus/tests/helpers/isolated-redis";
import { withLane, type Finding, type Lane, type Report } from "./harness/audit";
import { poll, type StressCore } from "./harness/core";
import {
  acceptsPublication,
  checkpointed,
  crash,
  letsPieceStart,
  start,
  stop,
  work,
} from "./harness/faults";
import { check } from "./harness/known";
import { payload } from "./harness/payload";

const KIB = 1024;
const MIB = 1024 * KIB;
const UNTOLD = "the model does not see the command that had started";
const FULL = process.env.LILAC_STRESS_TIER === "full";
const SEED = Number(process.env.LILAC_STRESS_SEED ?? Date.now() % 1_000_000);

/** Each case has its own Core, and all run at once, because most of the time is a lease of 60 s. */
function crashTest(name: string, id: string, use: (lane: Lane) => Promise<Finding[]>): void {
  test.concurrent(name, async () => {
    const findings = await withLane(id, {}, async (lane, found) => {
      found.push(...(await use(lane)));
    });
    check(id, findings);
  });
}

crashTest("a crash while the request is published", "crash-publication", async (lane) => {
  const { findings } = await lane.run({
    ...work(lane.name, 0),
    restart: true,
    fault: async (core, report) => {
      // Core must not get the request back from the stream before it ends.
      core.redisProxy.delayReplies(300);
      await withinRedisDeadline(
        core.redisProxy.onReply(acceptsPublication, "hold"),
        "the publication of the request",
      );
      await core.kill();
      core.redisProxy.delayReplies(0);
      const claims = await core.redis.keys("lilac:event-bus:v2:request-publication-claim:*");
      if (claims.length === 0) throw new Error("Core ended without a claim on the publication");
      await start(core, report);
    },
  });
  return findings;
});

crashTest("a crash while the model has the request", "crash-model-call", async (lane) => {
  const gate = lane.core.model.hold(lane.name);
  const { findings } = await lane.run({
    ...work(lane.name, 0),
    fault: async (core, report) => {
      await gate.reached;
      await crash(core, report);
      gate.release();
    },
  });
  return findings;
});

/** Core ends while a command runs. The model must know then that the command had started. */
function toolCallTest(
  name: string,
  id: string,
  restart: (core: StressCore, report: Report) => Promise<void>,
): void {
  crashTest(name, id, async (lane) => {
    const expected = payload("paragraphs", 64 * KIB);
    const effects = Bun.file(`${lane.core.layout.workspace}/${id}.txt`);
    const command = `echo ran >> ${id}.txt; sleep 30`;
    let ended = false;
    let told = false;
    const { findings } = await lane.run({
      id,
      expected,
      modelCalls: 2,
      script: (request) => {
        if (!ended) return { toolCalls: [{ name: "bash", args: { command } }] };
        told ||= JSON.stringify(request.messages).includes(command);
        return { text: expected.text };
      },
      fault: async (core, report) => {
        await poll(() => effects.exists(), 10_000);
        await checkpointed(core, command);
        ended = true;
        await restart(core, report);
      },
    });
    const runs = (await effects.text()).trim().split("\n").length;
    if (runs > 1) findings.push({ verdict: "REPEAT", detail: `the command ran ${runs} times` });
    if (!told) findings.push({ verdict: "LOSS", detail: UNTOLD });
    return findings;
  });
}

toolCallTest("a crash while a tool runs", "crash-tool-call", crash);

toolCallTest("a stop while a tool runs", "stop-tool-call", async (core, report) => {
  await stop(core, report);
  await start(core, report);
});

crashTest("a cancel while a tool runs", "cancel-tool-call", async (lane) => {
  const id = lane.name;
  const thread = await lane.session.createThread(id);
  const effects = Bun.file(`${lane.core.layout.workspace}/${id}.txt`);
  const command = `echo ran >> ${id}.txt; sleep 30`;
  const { findings } = await lane.run({
    id,
    thread,
    modelCalls: 1,
    mayFail: true,
    script: () => ({ toolCalls: [{ name: "bash", args: { command } }] }),
    fault: async () => {
      await poll(() => effects.exists(), 10_000);
      const commandId = crypto.randomUUID();
      await lane.session.rpc.runs.cancel({ threadId: thread, commandId, historyGeneration: 0 });
    },
  });
  let told = false;
  const next = lane.core.model.script(`${id}-next`, ({ messages }) => {
    told = JSON.stringify(messages).includes(command);
    return { text: "Done." };
  });
  await lane.ask(thread, `${next} What happened?`, 30_000);
  if (!told) findings.push({ verdict: "LOSS", detail: UNTOLD });
  return findings;
});

crashTest("a crash while a piece of the reply is applied", "crash-output", async (lane) => {
  const { findings } = await lane.run({
    ...work(lane.name, 3_000),
    restart: true,
    fault: async (core, report) => {
      await core.redisProxy.onReply(letsPieceStart(), "hold");
      await crash(core, report);
    },
  });
  return findings;
});

crashTest("a stop while a piece of the reply is applied", "stop-output", async (lane) => {
  const { findings } = await lane.run({
    ...work(lane.name, 3_000),
    fault: async (core, report) => {
      await core.redisProxy.onReply(letsPieceStart(), "hold");
      await stop(core, report);
      await start(core, report);
    },
  });
  return findings;
});

/** The answer is stored, and its run waits for an agent. Core must not ask for that answer again. */
crashTest("a crash while an answered turn waits for its agent", "crash-answered", async (lane) => {
  const id = lane.name;
  const { model } = lane.core;
  let restarted = false;
  const child = model.script(`${id}-child`, async () => {
    // test-wait-justification: the agent has to work for as long as Core takes to end
    if (!restarted) await Bun.sleep(20_000);
    return { text: "agent result" };
  });
  const task = { task: `${child} go`, title: "Child", mode: "deferred" };
  const { findings } = await lane.run({
    id,
    expected: { text: "The agent works.The agent is done.", records: 0 },
    modelCalls: 3,
    script: (request) => {
      if (JSON.stringify(request.messages).includes("agent result"))
        return { text: "The agent is done." };
      if (request.messages.some((message) => message.role === "tool"))
        return { text: "The agent works." };
      return { toolCalls: [{ name: "subagent_delegate", args: task }] };
    },
    fault: async (core, report) => {
      // The child has no answer yet, so this is the answer of the parent.
      await checkpointed(core, '"answerFinished":true');
      restarted = true;
      await crash(core, report);
    },
  });
  return findings;
});

for (let part = 0; part < (FULL ? 5 : 3); part++)
  crashTest(`crashes at random moments, part ${part}`, "random-crash", async (lane) => {
    const findings: Finding[] = [];
    for (let round = 0; round < (FULL ? 5 : 1); round++) {
      const share = (Bun.hash.xxHash32(`${SEED}:${part}:${round}`) >>> 0) / 2 ** 32;
      const delayMs = Math.round(share * 2_000);
      const id = `random-crash-${part}-${round}`;
      console.log(`${id}: seed ${SEED}, crash after ${delayMs} ms`);
      const outcome = await lane.run({
        ...work(id, 1_000),
        fault: async (core, report) => {
          // test-wait-justification: the crash comes after a time chosen from the seed
          await Bun.sleep(delayMs);
          await crash(core, report);
        },
      });
      findings.push(...outcome.findings);
    }
    return findings;
  });

crashTest("a stop while a large reply keeps Core busy", "stop-while-busy", async (lane) => {
  const id = lane.name;
  const text = payload("lines", 16 * MIB).text;
  let stopped = false;
  const { findings } = await lane.run({
    id,
    payloadBytes: Buffer.byteLength(text),
    modelCalls: 2,
    script: () => (stopped ? { text: "the rest" } : { text, pace: { delta: 1 * KIB } }),
    fault: async (core, report) => {
      await poll(() => core.model.forScenario(id).length > 0, 10_000);
      // test-wait-justification: the stop has to come while Core works on the reply, which takes about 4 s
      await Bun.sleep(2_000);
      stopped = true;
      await stop(core, report);
      await start(core, report);
    },
  });
  return findings;
});
