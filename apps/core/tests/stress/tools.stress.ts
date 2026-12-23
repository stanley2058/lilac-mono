import { afterAll, beforeAll, test } from "bun:test";
import path from "node:path";
import type { ScenarioScript } from "../e2e/harness";
import { Lane, withLane, type Finding, type Report, type StressCase } from "./harness/audit";
import { poll } from "./harness/core";
import { check } from "./harness/known";
import { payload, verify, type Payload, type Shape } from "./harness/payload";
import { deliver, type Delivery } from "./harness/tools";

const KIB = 1024;
const MIB = 1024 * KIB;
const FULL = process.env.LILAC_STRESS_TIER === "full";
/** `tools.output.maxPreviewBytes`: the most that a result holds itself. */
const PREVIEW = 40 * KIB;

const MCP_SERVERS = {
  files: {
    transport: "stdio",
    command: process.execPath,
    args: [path.join(import.meta.dir, "fixtures/mcp-files.ts")],
  },
};

let lane: Lane;
beforeAll(async () => {
  lane = await Lane.open("tools", {
    mcpServers: MCP_SERVERS,
    // Without it, search follows the ignore rules of the repository that the run directory is in.
    prepare: async ({ workspace }) => void (await Bun.$`git init --quiet ${workspace}`),
  });
}, 90_000);

afterAll(async () => {
  if (lane) check("close", await lane.close());
}, 120_000);

async function writeFile(own: Lane, name: string, content: string): Promise<string> {
  const file = path.join(own.core.layout.workspace, name);
  await Bun.write(file, content);
  return file;
}

const DONE = { text: "done", records: 0 } satisfies Payload;

async function runTools(
  own: Lane,
  id: string,
  deliveries: readonly Delivery[],
  extra: Partial<StressCase> = {},
): Promise<Finding[]> {
  const { script, damage } = deliver(deliveries);
  const bytes = deliveries.reduce((total, { sent }) => total + Buffer.byteLength(sent.text), 0);
  const { findings } = await own.run({
    id,
    script,
    expected: DONE,
    payloadBytes: bytes,
    modelCalls: 100,
    ...extra,
  });
  const lost = damage();
  for (const { verdict, detail } of lost) console.log(`  ${verdict}: ${detail}`);
  return [...findings, ...lost];
}

/** Records up to `bytes`, then filler, so that the size is exact. */
function exactly(shape: Shape, bytes: number): Payload {
  const sent = payload(shape, bytes - 512);
  return { ...sent, text: sent.text + ".".repeat(bytes - Buffer.byteLength(sent.text)) };
}

const SIZES: readonly (readonly [Shape, number])[] = [
  ["lines", PREVIEW - 1],
  ["lines", PREVIEW],
  ["lines", 2 * PREVIEW],
  ...(["lines", "one-line", "cjk", "emoji", "markup"] as const).map(
    (shape) => [shape, PREVIEW + 1] as const,
  ),
];

/** One result of each shape and size around the limit, all from the same step. */
async function aroundPreview(
  id: string,
  callOf: (file: string) => Delivery["call"],
): Promise<Finding[]> {
  const deliveries = await Promise.all(
    SIZES.map(async ([shape, bytes]) => {
      const sent = exactly(shape, bytes);
      const label = `${shape} of ${bytes} bytes`;
      const file = await writeFile(lane, `${id}-${shape}-${bytes}.txt`, sent.text);
      return { label, sent, call: callOf(file) };
    }),
  );
  return runTools(lane, id, deliveries);
}

test("Bash output around the preview limit", async () => {
  const id = "bash-output";
  check(
    id,
    await aroundPreview(id, (file) => ({ name: "bash", args: { command: `cat ${file}` } })),
  );
});

test("Bash errors around the preview limit", async () => {
  const id = "bash-errors";
  const callOf = (file: string) => ({ name: "bash", args: { command: `cat ${file} >&2; exit 1` } });
  check(id, await aroundPreview(id, callOf));
});

test("MCP results around the preview limit", async () => {
  const id = "mcp-output";
  check(id, await aroundPreview(id, (file) => ({ name: "mcp_files_show", args: { path: file } })));
});

test("files around the preview limit", async () => {
  const id = "read-file";
  check(id, await aroundPreview(id, (file) => ({ name: "read", args: { path: file } })));
});

test("Bash output with a credential in every eighth line", async () => {
  const id = "bash-headers";
  const sent = payload("headers", 256 * KIB);
  const file = await writeFile(lane, `${id}.txt`, sent.text);
  const call = { name: "bash", args: { command: `cat ${file}` } };
  check(id, await runTools(lane, id, [{ label: "headers", sent, call }]));
});

test("one long line of output with a credential in it", async () => {
  const id = "bash-long-line";
  const sent = payload("compact", 256 * KIB);
  const file = await writeFile(lane, `${id}.txt`, sent.text);
  const call = { name: "bash", args: { command: `cat ${file}` } };
  check(id, await runTools(lane, id, [{ label: "compact", sent, call }]));
});

test("errors after output that ends in an open terminal escape", async () => {
  const id = "bash-open-escape";
  const sent = payload("lines", 8 * KIB);
  const errors = await writeFile(lane, `${id}.txt`, sent.text);
  const command = `head -c ${2 * PREVIEW} /dev/zero | tr '\\0' x; printf '\\033]0;title'; cat ${errors} >&2`;
  const call = { name: "bash", args: { command } };
  check(id, await runTools(lane, id, [{ label: "stderr", sent, call }]));
});

test("blank lines from Bash and MCP", async () => {
  for (const [id, callOf] of [
    ["bash-blank-lines", (file: string) => ({ name: "bash", args: { command: `cat ${file}` } })],
    ["mcp-blank-lines", (file: string) => ({ name: "mcp_files_show", args: { path: file } })],
  ] as const) {
    const sent = payload("lines", 1 * KIB);
    const file = await writeFile(lane, `${id}.txt`, `${"\n".repeat(32 * KIB)}${sent.text}`);
    check(id, await runTools(lane, id, [{ label: "the end", sent, call: callOf(file) }]));
  }
});

test("a large web page while another thread works", async () => {
  const id = "large-web-page";
  const sent = payload("lines", 370 * KIB);
  const blocks = sent.text.replaceAll(
    /^.+$/gmu,
    "<div class='s'><p>$& with <a href='/x'>a link</a></p></div>",
  );
  const requested = Promise.withResolvers<void>();
  await using page = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: () => {
      requested.resolve();
      return new Response(`<title>Page</title>${blocks}`, {
        headers: { "content-type": "text/html" },
      });
    },
  });
  const command = `tools fetch ${page.url} --format=text --max-characters=${MIB}`;
  const call = { name: "bash", args: { command, timeoutMs: 60_000 } };
  const fault = async (_core: unknown, report: Report) => {
    await requested.promise;
    await lane.checkCanary(report);
  };
  check(id, await runTools(lane, id, [{ label: "page", sent, call }], { fault }));
});

test("results that take more room than one session has", async () => {
  const id = "many-large-results";
  const config = { tools: { output: { artifactMaxBytesPerSession: 1 * MIB } } };
  let refused = 0;
  const isLossTold = (seen: string) => {
    const isTold = seen.includes("the complete output could not be retained");
    if (isTold) refused += 1;
    return isTold;
  };
  const findings = await withLane(id, { config }, async (own, found) => {
    const deliveries = await Promise.all(
      Array.from({ length: 6 }, async (_, index) => {
        const sent = payload("lines", 200 * KIB, index + 1);
        const file = await writeFile(own, `${id}-${index}.txt`, sent.text);
        const call = { name: "bash", args: { command: `cat ${file}` } };
        return { label: `result ${index}`, sent, call, isLossTold };
      }),
    );
    found.push(...(await runTools(own, id, deliveries)));
  });
  // Five of the six results fit.
  if (refused > 1) findings.push({ verdict: "LOSS", detail: `${refused} results were refused` });
  check(id, findings);
});

test("a search in small and large files", async () => {
  const id = "search-large-file";
  const missed: string[] = [];
  const sizes = [1, 9, 11, 40];
  const line = "an ordinary line of a log file with some words in it\n";
  await Promise.all(
    sizes.map((size) =>
      writeFile(
        lane,
        `${id}/${size}.log`,
        `${line.repeat((size * MIB) / line.length)}needle-${size}-end\n`,
      ),
    ),
  );
  const { findings } = await lane.run({
    id,
    expected: DONE,
    payloadBytes: 61 * MIB,
    modelCalls: 2,
    script: (_request, model) => {
      if (model.step === 0)
        return {
          toolCalls: sizes.map((size) => ({
            name: "grep",
            args: { pattern: `needle-${size}-end` },
          })),
        };
      for (const [index, { output }] of model.lastToolResults.entries())
        if (!output.includes(`${id}/${sizes[index]}.log`))
          missed.push(`${sizes[index]} MiB: ${output}`);
      return DONE;
    },
  });
  if (missed.length) findings.push({ verdict: "LOSS", detail: `no match in ${missed.join("; ")}` });
  check(id, findings);
});

test("a search right after a command wrote the file", async () => {
  const id = "search-after-write";
  const rounds = 20;
  const missed: number[] = [];
  const { findings } = await lane.run({
    id,
    expected: DONE,
    payloadBytes: 64 * KIB,
    modelCalls: 2 * rounds + 1,
    script: (_request, model) => {
      const round = Math.floor(model.step / 2);
      const needle = (index: number) => `written-${index}-end`;
      if (model.step % 2 === 1)
        return { toolCalls: [{ name: "grep", args: { pattern: needle(round) } }] };
      if (round > 0 && !model.result("grep").includes(`${id}.txt`)) missed.push(round - 1);
      if (round === rounds) return DONE;
      const command = `echo ${needle(round)} >> ${id}.txt`;
      return { toolCalls: [{ name: "bash", args: { command } }] };
    },
  });
  if (missed.length)
    findings.push({
      verdict: "LOSS",
      detail: `${missed.length} of ${rounds} searches missed a line that was there`,
    });
  check(id, findings);
});

test("a job that prints more than its log holds", async () => {
  const id = "large-job";
  const last = "error: the build failed at the very end";
  const command = `yes 'an ordinary line of build output' | head -c ${52 * MIB}; echo '${last}'; exit 7`;
  let told = false;
  const { findings } = await lane.run({
    id,
    expected: DONE,
    // Only the end of the log reaches the model.
    payloadBytes: 64 * KIB,
    modelCalls: 4,
    script: (request) => {
      const text = JSON.stringify(request.messages);
      if (!text.includes("jobId"))
        return { toolCalls: [{ name: "bash", args: { command, background: "await" } }] };
      if (!text.includes("outputTail"))
        return { toolCalls: [{ name: "skip_reply", args: { reason: "Waiting for the job." } }] };
      told = text.split(last).length > 2;
      return DONE;
    },
  });
  if (!told)
    findings.push({ verdict: "LOSS", detail: "the report of the job lacks its last line" });
  check(id, findings);
});

test("the log of a job, read from start to end", async () => {
  const id = "job-pages";
  const page = 64 * KIB;
  const shapes = ["lines", "cjk"] as const;
  const sent = shapes.map((shape) => payload(shape, 150 * KIB));
  const files = await Promise.all(
    sent.map(({ text }, index) => writeFile(lane, `${id}-${index}.txt`, text)),
  );
  let logs: string[] = [];
  const { findings } = await lane.run({
    id,
    expected: DONE,
    payloadBytes: 300 * KIB,
    modelCalls: 20,
    script: (request) => {
      const results = new Map(
        request.messages.flatMap((message) =>
          message.role === "tool" ? [[message.callId, message.output] as const] : [],
        ),
      );
      if (!results.has("start0"))
        return {
          toolCalls: files.map((file, index) => ({
            id: `start${index}`,
            name: "bash",
            args: { command: `cat ${file}`, background: "await" },
          })),
        };
      const waiting =
        JSON.stringify(request.messages).split("outputTailTruncated").length <= files.length;
      if (waiting)
        return { toolCalls: [{ name: "skip_reply", args: { reason: "Waiting for the jobs." } }] };
      logs = files.map(() => "");
      const toolCalls = files.flatMap((_, index) => {
        const { jobId } = (JSON.parse(results.get(`start${index}`)!) as { job: { jobId: string } })
          .job;
        for (let fromByte = 0; ; fromByte += page) {
          const id = `read${index}-${fromByte}`;
          const read = results.get(id);
          if (!read)
            return [
              { id, name: "job", args: { action: "read", jobId, fromByte, tailBytes: page } },
            ];
          const { output, totalBytes } = JSON.parse(read) as { output: string; totalBytes: number };
          logs[index] += output;
          if (fromByte + page >= totalBytes) return [];
        }
      });
      return toolCalls.length ? { toolCalls } : DONE;
    },
  });
  for (const [index, shape] of shapes.entries())
    for (const { verdict, detail } of verify(sent[index]!, logs[index] ?? ""))
      findings.push({ verdict, detail: `${shape}: ${detail}` });
  check(id, findings);
});

/** The model reads the file, then replaces one line of it. */
function edit(target: string, line: string, lines: string[], done: (answer: string) => void) {
  return ((_request, model) => {
    if (model.step === 0)
      return { toolCalls: [{ name: "read", args: { path: target, format: "hashline" } }] };
    if (model.step === 1) {
      const { hashlineContent } = model.json<{ hashlineContent: string }>("read");
      const pos = hashlineContent.split("\n").find((found) => found.endsWith(`:${line}`));
      const edits = [{ op: "replace", pos: pos?.split(":")[0], lines }];
      return { toolCalls: [{ name: "edit", args: { path: target, edits } }] };
    }
    done(model.result("edit"));
    return DONE;
  }) satisfies ScenarioScript;
}

test("large text written to a file with an edit", async () => {
  const id = "large-edit";
  const sent = payload("markup", 256 * KIB);
  const target = await writeFile(lane, `${id}.txt`, "before\nHOLE\nafter\n");
  const { findings } = await lane.run({
    id,
    expected: DONE,
    payloadBytes: Buffer.byteLength(sent.text),
    modelCalls: 3,
    script: edit(target, "HOLE", sent.text.split("\n"), () => {}),
  });
  const written = await Bun.file(target).text();
  findings.push(...verify(sent, written));
  if (written !== `before\n${sent.text}\nafter\n`)
    findings.push({ verdict: "CORRUPT", detail: "the file differs from what the model wrote" });
  check(id, findings);
});

test("an edit next to bytes that are not text", async () => {
  const id = "edit-invalid-text";
  const before = "line one\ncaf\xe9 \xff\xfe raw\nline three\n";
  const target = path.join(lane.core.layout.workspace, `${id}.txt`);
  await Bun.write(target, Buffer.from(before, "latin1"));
  let answer = "";
  const { findings } = await lane.run({
    id,
    expected: DONE,
    modelCalls: 3,
    script: edit(target, "line three", ["line 3"], (text) => {
      answer = text;
    }),
  });
  const after = Buffer.from(await Bun.file(target).arrayBuffer()).toString("latin1");
  if (after === before) {
    findings.push({ verdict: "FAILED", detail: answer });
    if (!answer.includes("not valid UTF-8"))
      findings.push({ verdict: "OPAQUE", detail: "the answer does not name the reason" });
  } else if (after !== before.replace("line three", "line 3"))
    findings.push({ verdict: "CORRUPT", detail: "the edit changed bytes that it did not name" });
  check(id, findings);
});

test("a command larger than one argument may be", async () => {
  const id = "large-command";
  const sent = payload("lines", 160 * KIB);
  const target = path.join(lane.core.layout.workspace, `${id}.txt`);
  let answer = "";
  const { findings } = await lane.run({
    id,
    expected: DONE,
    payloadBytes: Buffer.byteLength(sent.text),
    modelCalls: 2,
    script: (_request, model) => {
      const command = `cat > ${target} <<'END'\n${sent.text}\nEND`;
      if (model.step === 0) return { toolCalls: [{ name: "bash", args: { command } }] };
      answer = model.result("bash");
      return DONE;
    },
  });
  const written = await Bun.file(target)
    .text()
    .catch(() => undefined);
  if (written !== undefined) findings.push(...verify(sent, written));
  else if (!/large|long|size|limit|bytes|KiB|KB/iu.test(answer))
    findings.push({ verdict: "OPAQUE", detail: answer });
  check(id, findings);
});

test("a read of a pipe that nobody writes to", async () => {
  const id = "read-pipe";
  const pipe = path.join(lane.core.layout.workspace, id);
  await Bun.$`mkfifo ${pipe}`;
  let answer = "";
  const { findings } = await lane.run({
    id,
    expected: DONE,
    modelCalls: 2,
    budgetMs: 10_000,
    script: (_request, model) => {
      if (model.step === 0) return { toolCalls: [{ name: "read", args: { path: pipe } }] };
      answer = model.result("read");
      return DONE;
    },
  });
  if (!answer.includes("not a regular file")) findings.push({ verdict: "OPAQUE", detail: answer });
  check(id, findings);
});

/** The daemon leaves the process group of the command and holds its output open. */
function daemon(id: string): { readonly command: string; readonly stop: () => Promise<void> } {
  const pidFile = path.join(lane.core.layout.workspace, `${id}.pid`);
  return {
    command: `setsid sh -c 'echo $$ > ${pidFile}; exec sleep 600' & echo started`,
    stop: async () => void process.kill(Number(await Bun.file(pidFile).text()), "SIGKILL"),
  };
}

test("a command whose daemon keeps the output open, then a cancel", async () => {
  const id = "daemon-output-cancel";
  const { command, stop } = daemon(id);
  const thread = await lane.session.createThread(id);
  const { findings } = await lane.run({
    id,
    thread,
    modelCalls: 1,
    mayFail: true,
    budgetMs: 15_000,
    script: () => ({ toolCalls: [{ name: "bash", args: { command } }] }),
    fault: async (core) => {
      await poll(() => core.model.forScenario(id).length > 0, 10_000);
      // test-wait-justification: a user cancels after the command has shown no result for a while
      await Bun.sleep(2_000);
      const input = { threadId: thread, commandId: crypto.randomUUID(), historyGeneration: 0 };
      // Core answers when the run has ended, so the case does not wait for it.
      void lane.session.rpc.runs.cancel(input).catch(() => {});
    },
  });
  await stop();
  check(id, findings);
});

test("a command whose daemon keeps the output open, with a time limit", async () => {
  const id = "daemon-output-timeout";
  const { command, stop } = daemon(id);
  let answer = "";
  const { findings } = await lane.run({
    id,
    expected: DONE,
    modelCalls: 2,
    budgetMs: 15_000,
    script: (_request, model) => {
      const args = { command, timeoutMs: 1_000 };
      if (model.step === 0) return { toolCalls: [{ name: "bash", args }] };
      answer = model.result("bash");
      return DONE;
    },
  });
  await stop();
  if (!answer.includes("started")) findings.push({ verdict: "LOSS", detail: answer });
  if (!answer.includes("wall_clock")) findings.push({ verdict: "OPAQUE", detail: answer });
  check(id, findings);
});
