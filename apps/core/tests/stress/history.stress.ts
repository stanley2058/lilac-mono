import { afterAll, beforeAll, test } from "bun:test";
import path from "node:path";
import { crc32, deflateSync } from "node:zlib";
import type { ModelRequest, ScenarioScript } from "../e2e/harness";
import { inputTokens } from "../e2e/harness/scripted-model";
import { Lane, withLane, type Finding, type StressCase } from "./harness/audit";
import { poll } from "./harness/core";
import { check } from "./harness/known";
import { payload, verify, type Payload } from "./harness/payload";
import { deliver } from "./harness/tools";

const KIB = 1024;
const FULL = process.env.LILAC_STRESS_TIER === "full";
const CONTEXT_TOKENS = 200_000;
/** As models that run locally often have. */
const SMALL_CONTEXT_TOKENS = 60_000;
/** What one tool call may count for in `payloadBytes`, because its own record is larger than a short result. */
const CALL_BYTES = KIB;
const DONE = { text: "done", records: 0 } satisfies Payload;

function modelsConfig(contextTokens: number) {
  const capability = {
    attachment: true,
    limit: { context: contextTokens, output: 2_000 },
    modalities: { input: ["text", "image"], output: ["text"] },
  };
  return {
    main: { model: "openai-compatible/scripted-main" },
    fast: { model: "openai-compatible/scripted-fast" },
    capability: {
      overrides: {
        "openai-compatible/scripted-main": capability,
        "openai-compatible/scripted-fast": capability,
      },
    },
  };
}

/** A summary that says what the user asked for last, as a real one does. */
const summarize: ScenarioScript = (request) => {
  const tags = textsOf(request).match(/\[scenario:[a-z0-9-]+\]/gu) ?? [];
  return { text: `## Goal\nAnswer ${tags.at(-1)}\n\n## Progress\nThe calls so far are done.` };
};

function historyOptions({ contextTokens = CONTEXT_TOKENS, agent = {} } = {}) {
  const retry = { enabled: true, maxRetries: 3, baseDelayMs: 10, maxDelayMs: 10 };
  return { config: { models: modelsConfig(contextTokens), agent: { retry, ...agent } } };
}

function limitContext(lane: Lane, contextTokens = CONTEXT_TOKENS): Lane {
  lane.core.model.contextTokens = contextTokens;
  lane.core.model.summarize = summarize;
  return lane;
}

function textsOf(request: ModelRequest): string {
  return request.messages
    .map((message) => (message.role === "tool" ? message.output : message.text))
    .join("\n");
}

/** Everything of `sent` that no accepted request held, neither for an answer nor for a summary. */
function unseen(lane: Lane, since: number, sent: Payload): Finding[] {
  const accepted = lane.core.model.requests
    .slice(since)
    .filter((entry) => entry.reply && !entry.reply.fault)
    .map((entry) => textsOf(entry.request));
  return verify(sent, accepted.join("\n")).filter(({ verdict }) => verdict !== "REPEAT");
}

/** Summaries of a history that would still have fit in half of the context window. */
function early(lane: Lane, id: string, since: number, contextTokens: number): Finding[] {
  const requests = lane.core.model.requests
    .slice(since)
    .filter((entry) => textsOf(entry.request).includes(`[scenario:${id}-`));
  const sizes = requests.flatMap(({ scenario }, index) => {
    const before = requests[index - 1];
    return scenario === "summary" && before && before.scenario !== "summary"
      ? [inputTokens(before.request)]
      : [];
  });
  console.log(`summaries after requests of ${sizes.join(", ")} tokens`);
  if (!sizes.some((size) => size < contextTokens / 2)) return [];
  const detail = `summarized after a request of ${Math.min(...sizes)} of ${contextTokens} tokens`;
  return [{ verdict: "AMPLIFY", detail }];
}

let lane: Lane;
beforeAll(async () => {
  lane = limitContext(await Lane.open("history", historyOptions()));
}, 90_000);

afterAll(async () => {
  if (lane) check("close", await lane.close());
}, 120_000);

function split(sent: Payload, parts: number): string[] {
  const lines = sent.text.split("\n");
  const start = (part: number) => Math.floor((part * lines.length) / parts);
  return Array.from({ length: parts }, (_, part) =>
    lines.slice(start(part), start(part + 1)).join("\n"),
  );
}

/** Prompts that together pass the context window. The model must see each of them, if only for a summary. */
async function manyTurns(own: Lane, id: string, turns: number, promptBytes: number) {
  const sent = payload("lines", turns * promptBytes);
  const thread = await own.session.createThread(id);
  const since = own.core.model.requests.length;
  const findings: Finding[] = [];
  for (const [turn, prompt] of split(sent, turns).entries()) {
    const outcome = await own.run({
      id: `${id}-${turn}`,
      thread,
      prompt,
      payloadBytes: prompt.length,
      expected: DONE,
      modelCalls: 2,
      script: () => ({ text: "done" }),
    });
    findings.push(...outcome.findings);
  }
  return { findings: [...findings, ...unseen(own, since, sent)], since };
}

test("a thread that fills the context several times", async () => {
  const { findings, since } = await manyTurns(lane, "many-turns", FULL ? 40 : 15, 60 * KIB);
  check("many-turns", [...findings, ...early(lane, "many-turns", since, CONTEXT_TOKENS)]);
});

/** One step whose results together pass the context window, though each is under the preview limit. */
async function wideStep(own: Lane, id: string, sent: Payload, calls: number) {
  const files = await Promise.all(
    split(sent, calls).map(async (part, index) => {
      const file = path.join(own.core.layout.workspace, `${id}-${index}.txt`);
      await Bun.write(file, part);
      return file;
    }),
  );
  const since = own.core.model.requests.length;
  let called = false;
  const { findings } = await own.run({
    id,
    payloadBytes: Buffer.byteLength(sent.text),
    modelCalls: 4,
    script: () => {
      if (called) return { text: "done" };
      called = true;
      return {
        toolCalls: files.map((file) => ({ name: "bash", args: { command: `cat '${file}'` } })),
      };
    },
  });
  return [...findings, ...unseen(own, since, sent)];
}

test("one step that passes the context window, in English and in Chinese", async () => {
  const cases = [
    { id: "wide-step", shape: "lines", calls: 25 },
    // Core counts Chinese text as a quarter of its tokens.
    { id: "wide-step-cjk", shape: "cjk", calls: 20 },
  ] as const;
  for (const { id, shape, calls } of cases)
    check(id, await wideStep(lane, id, payload(shape, calls * 36 * KIB), calls));
});

/** A prompt just under the length that Core accepts. The model must see it as it was written. */
async function longPrompt(own: Lane, id: string): Promise<Finding[]> {
  const sent = payload("lines", 63 * KIB);
  let seen = "";
  const { findings } = await own.run({
    id,
    prompt: sent.text,
    payloadBytes: sent.text.length,
    expected: DONE,
    modelCalls: 1,
    script: (request) => {
      seen = textsOf(request);
      return { text: "done" };
    },
  });
  return [...findings, ...verify(sent, seen)];
}

test("a prompt near the length limit", async () => {
  check("long-prompt", await longPrompt(lane, "long-prompt"));
});

/** Noise, so that it does not compress, just below the size that Core sends without a preview. */
function noisePng(seed: number): Uint8Array<ArrayBuffer> {
  const side = 580;
  const row = side * 3 + 1;
  const pixels = Buffer.alloc(row * side);
  let state = seed;
  for (let index = 0; index < pixels.length; index++) {
    state = (Math.imul(state, 1_103_515_245) + 12_345) >>> 0;
    pixels[index] = index % row === 0 ? 0 : state >>> 16;
  }
  const chunk = (type: string, data: Uint8Array) => {
    const body = Buffer.concat([Buffer.from(type), data]);
    const framed = Buffer.alloc(8 + body.length);
    framed.writeUInt32BE(data.length, 0);
    body.copy(framed, 4);
    framed.writeUInt32BE(crc32(body), 4 + body.length);
    return framed;
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(side, 0);
  header.writeUInt32BE(side, 4);
  header.set([8, 2], 8);
  return new Uint8Array(
    Buffer.concat([
      Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
      chunk("IHDR", header),
      chunk("IDAT", deflateSync(pixels)),
      chunk("IEND", Buffer.alloc(0)),
    ]),
  );
}

async function upload(own: Lane, thread: string, body: Uint8Array<ArrayBuffer>): Promise<string> {
  const { session, core } = own;
  const { id } = await session.rpc.resources.reserve({
    threadId: thread,
    commandId: crypto.randomUUID(),
    name: "noise.png",
    mediaType: "image/png",
    size: body.length,
  });
  const { status } = await fetch(`${core.layout.nativeUrl}/api/uploads/${encodeURIComponent(id)}`, {
    method: "PUT",
    headers: {
      cookie: session.credentials.cookie,
      origin: core.layout.nativeUrl,
      "content-type": "image/png",
      "content-length": String(body.length),
    },
    body,
  });
  if (status >= 300) throw new Error(`The upload got ${status}`);
  return id;
}

function imagesIn(request: ModelRequest): number {
  return request.messages.reduce(
    (count, message) => count + (message.role === "user" ? message.files.length : 0),
    0,
  );
}

test("an image and ten tool steps", async () => {
  const id = "image-steps";
  const thread = await lane.session.createThread(id);
  const image = noisePng(1);
  const { findings } = await lane.run({
    id,
    thread,
    attachmentIds: [await upload(lane, thread, image)],
    payloadBytes: image.length,
    expected: DONE,
    modelCalls: 11,
    script: (request, model) => {
      if (imagesIn(request) !== 1) throw new Error("The model did not get the image");
      if (model.step === 10) return { text: "done" };
      return { toolCalls: [{ name: "bash", args: { command: "true" } }] };
    },
  });
  check(id, findings);
});

test("an image that a tool reads", async () => {
  const id = "tool-image";
  const file = path.join(lane.core.layout.workspace, "noise.png");
  const image = noisePng(3);
  await Bun.write(file, image);
  const { findings } = await lane.run({
    id,
    payloadBytes: image.length,
    expected: DONE,
    // Core may compact twice after a request that is too large.
    modelCalls: 4,
    script: (_request, model) =>
      model.step === 0 ? { toolCalls: [{ name: "read", args: { path: file } }] } : { text: "done" },
  });
  check(id, findings);
});

test("an image that the provider refuses", async () => {
  const thread = await lane.session.createThread("refused image");
  const attachmentIds = [await upload(lane, thread, noisePng(2))];
  const refuse =
    (message: string): ScenarioScript =>
    (request) =>
      imagesIn(request)
        ? { fault: { kind: "error", status: 400, code: "invalid_request_error", message } }
        : { text: "done" };
  const plain = "messages.0.content.1.image.source.base64: image exceeds the maximum";
  const turn = { thread, payloadBytes: 0, expected: DONE } satisfies Partial<StressCase>;
  const first = "refused-image";
  const { findings } = await lane.run({
    ...turn,
    id: first,
    attachmentIds,
    // The second request leaves the image out.
    modelCalls: 2,
    script: refuse(plain),
  });
  check(first, findings);
  const second = "refused-image-in-bytes";
  const { findings: more } = await lane.run({
    ...turn,
    id: second,
    attachmentIds,
    modelCalls: 2,
    script: refuse(`${plain}: 6291456 bytes > 5242880 bytes`),
  });
  check(second, more);
});

test("many messages sent while the model works", async () => {
  const id = "steers";
  // Core takes 128 messages that wait in one thread.
  const steers = FULL ? 120 : 50;
  const sent = payload("lines", steers * KIB);
  const thread = await lane.session.createThread(id);
  const gate = lane.core.model.hold(id);
  let seen = "";
  const { findings } = await lane.run({
    id,
    thread,
    payloadBytes: sent.text.length,
    expected: DONE,
    modelCalls: 2,
    script: (request) => {
      seen = textsOf(request);
      if (request.messages.some((message) => message.role === "tool")) return { text: "done" };
      return { toolCalls: [{ name: "bash", args: { command: "true" } }] };
    },
    fault: async (core) => {
      await gate.reached;
      for (const text of split(sent, steers))
        await lane.session.send(thread, text, { mode: "steer" });
      // A message that comes after the run's last request starts a turn of its own.
      const delivered = async () =>
        (await core.groups("lilac:event-bus:v2:cmd.request")).every(
          ({ pending, unread }) => pending + unread === 0,
        );
      await poll(delivered, 60_000);
      gate.release();
    },
  });
  check(id, [...findings, ...verify(sent, seen)]);
});

test("one step with many calls", async () => {
  const id = "wide-parallel";
  const deliveries = Array.from({ length: FULL ? 400 : 100 }, (_, index) => {
    const sent = payload("lines", 128, index);
    return {
      label: `call ${index}`,
      sent,
      call: { name: "bash", args: { command: `echo '${sent.text}'` } },
    };
  });
  const { script, damage } = deliver(deliveries);
  const { findings } = await lane.run({
    id,
    script,
    payloadBytes: CALL_BYTES * deliveries.length,
    expected: DONE,
    modelCalls: 2,
  });
  check(id, [...findings, ...damage()]);
});

test("one turn with many steps", async () => {
  const id = "many-steps";
  const steps = FULL ? 600 : 150;
  const sent = payload("lines", steps * 200);
  const results = split(sent, steps);
  let seen = "";
  const { findings } = await lane.run({
    id,
    payloadBytes: CALL_BYTES * steps,
    expected: DONE,
    budgetMs: 300_000,
    modelCalls: steps + 1,
    script: (request, model) => {
      seen = textsOf(request);
      const result = results[model.step];
      if (result === undefined) return { text: "done" };
      return { toolCalls: [{ name: "bash", args: { command: `echo '${result}'` } }] };
    },
  });
  check(id, [...findings, ...verify(sent, seen)]);
});

test("a compaction that takes longer than the idle limit", async () => {
  const id = "slow-compaction";
  const contextTokens = SMALL_CONTEXT_TOKENS;
  const options = historyOptions({ contextTokens, agent: { idleTimeoutMs: 3_000 } });
  const findings = await withLane(id, options, async (own, findings) => {
    limitContext(own, contextTokens).core.model.summarize = async (request, model) => {
      // test-wait-justification: the pause is the model's own speed, which is what the case tests
      await Bun.sleep(2_000);
      return summarize(request, model);
    };
    findings.push(...(await wideStep(own, id, payload("lines", 16 * 36 * KIB), 16)));
  });
  check(id, findings);
});

test("a small context", async () => {
  const contextTokens = SMALL_CONTEXT_TOKENS;
  const turns = "small-context-turns";
  const prompt = "small-context-prompt";
  const findings = await withLane(
    "small-context",
    historyOptions({ contextTokens }),
    async (own) => {
      limitContext(own, contextTokens);
      const { findings, since } = await manyTurns(own, turns, 6, 24 * KIB);
      check(turns, [...findings, ...early(own, turns, since, contextTokens)]);
      check(prompt, await longPrompt(own, prompt));
    },
  );
  check("small-context", findings);
});

test("small turns in a context of three times what they need", async () => {
  const id = "smaller-context";
  const findings = await withLane(
    id,
    historyOptions({ contextTokens: 32_000 }),
    async () => {},
  ).catch(({ message }: Error): Finding[] => {
    if (!message.startsWith("The canary failed")) throw new Error(message);
    return [{ verdict: "FAILED", detail: message }];
  });
  check(id, findings);
});
