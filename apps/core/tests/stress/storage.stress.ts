import { watch } from "node:fs";
import { readdir, stat } from "node:fs/promises";
import { randomBytes } from "node:crypto";
import path from "node:path";
import { test } from "bun:test";
import type { ScenarioScript } from "../e2e/harness";
import { BOUNDS, withLane, type Finding, type Lane, type Report } from "./harness/audit";
import { FakeCdn } from "./harness/cdn";
import { poll, type StressCore } from "./harness/core";
import { askOnDiscord, withDiscord } from "./harness/discord";
import { crash } from "./harness/faults";
import { check } from "./harness/known";
import { payload } from "./harness/payload";
import { FakeS3 } from "./harness/s3";

const MIB = 1024 * 1024;
/** Core cleans up once a minute. */
const MAINTENANCE_MS = 65_000;

type File = {
  readonly name: string;
  readonly body: Uint8Array<ArrayBuffer>;
  readonly size: number;
  readonly sha256: string;
};

function files(count: number, size: number): File[] {
  return Array.from({ length: count }, (_, index) => {
    const body = new Uint8Array(randomBytes(size));
    const sha256 = new Bun.CryptoHasher("sha256").update(body).digest("hex");
    return { name: `file-${index}.bin`, body, size, sha256 };
  });
}

/** The agent saves every attachment, and `damage` compares what it saved with what was sent. */
function collect(
  id: string,
  sent: readonly File[],
): {
  readonly script: ScenarioScript;
  readonly damage: () => Finding[];
} {
  let tries = 0;
  let output = "";
  return {
    script: (_request, model) => {
      const results = model.lastToolResults;
      if (results.length) {
        output = results[0]!.output;
        return { text: "all saved" };
      }
      const uris = new Set(model.userTexts.join("\n").match(/resource:\/\/[\w-]+/gu));
      const directory = `${id}-${++tries}`;
      const command = `mkdir ${directory} && cd ${directory} && tools resource.materialize ${[...uris].join(" ")} > result.json && sha256sum *.bin || cat result.json`;
      return { toolCalls: [{ name: "bash", args: { command, timeoutMs: 300_000 } }] };
    },
    damage: () =>
      sent.flatMap(({ name, sha256 }): Finding[] => {
        if (output.includes(sha256)) return [];
        const verdict = output.includes(`  ${name}`) ? "CORRUPT" : "LOSS";
        return [{ verdict, detail: `${name} is not what was sent: ${output}` }];
      }),
  };
}

function blobs(core: StressCore): string {
  return path.join(core.dataDir, "blobs");
}

/** The uploads that the cleanup of Core removes later, because their deadline is still to come. */
async function awaitingDeadline(core: StressCore): Promise<ReadonlySet<string>> {
  const directory = path.join(blobs(core), "expiry");
  const deadlines = (await readdir(directory)).filter((deadline) => Number(deadline) > Date.now());
  const ids = await Promise.all(deadlines.map((name) => readdir(path.join(directory, name))));
  return new Set(ids.flat());
}

/** Files of uploads that did not end. Core has no other way to find them than its own cleanup. */
async function checkAbandoned(core: StressCore, report: Report): Promise<void> {
  // test-wait-justification: Core runs maintenance once a minute and offers no trigger
  await Bun.sleep(MAINTENANCE_MS);
  const directory = path.join(blobs(core), "temporary");
  let bytes = 0;
  const waiting = await awaitingDeadline(core);
  const names = (await readdir(directory)).filter((name) => !waiting.has(name.split(".")[0]!));
  for (const name of names) bytes += (await stat(path.join(directory, name))).size;
  if (names.length)
    report("LEAK", `${names.length} abandoned uploads keep ${(bytes / MIB).toFixed(1)} MiB`);
}

test("many Discord attachments", async () => {
  const id = "discord-attachments";
  const cdn = await FakeCdn.start();
  try {
    const findings = await withDiscord(id, { env: cdn.coreEnv() }, async (lane, discord, found) => {
      const sent = files(10, 20 * MIB);
      const { script, damage } = collect(id, sent);
      const tag = lane.core.model.script(id, script);
      const { findings } = await lane.observe({
        id,
        payloadBytes: 0,
        action: async () => {
          const attached = sent.map((file) => ({ ...file, url: cdn.host(file.name, file.body) }));
          await askOnDiscord(discord, { content: `${tag} save`, files: attached }, "all saved");
          return true;
        },
      });
      found.push(...findings, ...damage());
    });
    check(id, findings);
  } finally {
    await cdn.stop();
  }
});

test.concurrent("a crash while Core downloads an attachment", async () => {
  const id = "crash-download";
  const cdn = await FakeCdn.start();
  try {
    const findings = await withDiscord(id, { env: cdn.coreEnv() }, async (lane, discord, found) => {
      const { core } = lane;
      const sent = files(1, 20 * MIB);
      const { script, damage } = collect(id, sent);
      const tag = core.model.script(id, script);
      const { findings } = await lane.observe({
        id,
        payloadBytes: 0,
        action: async (report) => {
          const [file] = sent;
          const attached = [{ ...file!, url: cdn.host(file!.name, file!.body, 5_000) }];
          const answer = askOnDiscord(
            discord,
            { content: `${tag} save`, files: attached },
            "all saved",
            180_000,
          );
          const temporary = path.join(blobs(core), "temporary");
          const started = await poll(async () => {
            const [name] = await readdir(temporary);
            return name !== undefined && (await stat(path.join(temporary, name))).size > MIB;
          }, 20_000);
          if (!started) throw new Error("Core did not store the attachment");
          await crash(core, report);
          await lane.reconnect();
          await answer;
          await checkAbandoned(core, report);
          return true;
        },
      });
      found.push(...findings, ...damage());
    });
    check(id, findings);
  } finally {
    await cdn.stop();
  }
});

test.concurrent("a crash while Core stores a tool result", async () => {
  const id = "crash-artifact";
  const config = { tools: { output: { artifactTtl: "10s" } } };
  const closed = await withLane(id, { config }, async (lane) => {
    const { core } = lane;
    const { launches } = core;
    const output = payload("lines", 20 * MIB);
    await Bun.write(`${core.layout.workspace}/output.txt`, output.text);
    const { findings } = await lane.run({
      id,
      modelCalls: 3,
      payloadBytes: output.text.length,
      mayFail: true,
      budgetMs: 120_000,
      // A second result would create the directory that the cleanup of the first one needs.
      script: () =>
        core.launches === launches
          ? { toolCalls: [{ name: "bash", args: { command: "cat output.txt" } }] }
          : { text: "done" },
      fault: async (_core, report) => {
        const { promise, resolve } = Promise.withResolvers<void>();
        const watcher = watch(path.join(blobs(core), "temporary"), () => resolve());
        await promise;
        watcher.close();
        await crash(core, report);
        await checkAbandoned(core, report);
      },
    });
    check(id, findings);
  });
  check(`${id}-close`, closed);
});

/** A body that a client sends at this speed. */
function slowly(body: Uint8Array<ArrayBuffer>, bytesPerSecond: number): ReadableStream<Uint8Array> {
  const began = performance.now();
  let sent = 0;
  return new ReadableStream({
    async pull(controller) {
      const early = (sent / bytesPerSecond) * 1_000 - (performance.now() - began);
      // test-wait-justification: the pause is the speed of the connection, which is what the case tests
      if (early > 0) await Bun.sleep(early);
      controller.enqueue(body.slice(sent, sent + MIB));
      sent += MIB;
      if (sent >= body.length) controller.close();
    },
  });
}

async function uploadAll(uploads: readonly Promise<string>[], report: Report): Promise<void> {
  for (const result of await Promise.allSettled(uploads))
    if (result.status === "rejected") report("FAILED", String(result.reason));
}

async function upload(
  lane: Lane,
  thread: string,
  file: File,
  body: BodyInit = file.body,
): Promise<string> {
  const { session, core } = lane;
  const { id } = await session.rpc.resources.reserve({
    threadId: thread,
    commandId: crypto.randomUUID(),
    name: file.name,
    mediaType: "application/octet-stream",
    size: file.size,
  });
  const { status } = await fetch(`${core.layout.nativeUrl}/api/uploads/${encodeURIComponent(id)}`, {
    method: "PUT",
    headers: {
      cookie: session.credentials.cookie,
      origin: core.layout.nativeUrl,
      "content-type": "application/octet-stream",
      "content-length": String(file.size),
    },
    body,
  });
  if (status >= 300) throw new Error(`The upload of ${file.name} got ${status}`);
  return id;
}

test("large uploads over a slow connection", async () => {
  const id = "local-slow-upload";
  const findings = await withLane(id, {}, async (lane, findings) => {
    const [file] = files(1, 500 * MIB);
    const observed = await lane.observe({
      id,
      payloadBytes: 0,
      memoryBytes: BOUNDS.fileMemoryBytes,
      action: async (report) => {
        const thread = await lane.session.createThread(id);
        // Core ends itself when its heap is too large for three checks, 5 s apart, so these take longer.
        const uploads = Array.from({ length: 3 }, (_, index) =>
          upload(lane, thread, { ...file!, name: `${index}.bin` }, slowly(file!.body, 12 * MIB)),
        );
        await uploadAll(uploads, report);
        return true;
      },
    });
    findings.push(...observed.findings);
  });
  check(id, findings);
});

test("uploads to slow S3 storage", async () => {
  const s3 = await FakeS3.start();
  try {
    const options = { config: { blobStorage: s3.coreConfig() }, env: s3.coreEnv() };
    const closed = await withLane("s3", options, async (lane) => {
      const upAndBack = async (id: string, sent: readonly File[]) => {
        const { script, damage } = collect(id, sent);
        const thread = await lane.session.createThread(id);
        const attachmentIds: string[] = [];
        const uploaded = await lane.observe({
          id: `${id}-upload`,
          payloadBytes: 0,
          memoryBytes: BOUNDS.fileMemoryBytes,
          action: async () => {
            attachmentIds.push(
              ...(await Promise.all(sent.map((file) => upload(lane, thread, file)))),
            );
            return true;
          },
        });
        check(`${id}-upload`, uploaded.findings);
        const read = await lane.run({
          id,
          thread,
          script,
          attachmentIds,
          payloadBytes: 0,
          modelCalls: 2,
          budgetMs: 300_000,
        });
        check(id, [...read.findings, ...damage()]);
      };
      await upAndBack("s3-many", files(32, MIB));
      await upAndBack("s3-large", files(2, 500 * MIB));
      s3.partMs = 2_000;
      const slow = await lane.observe({
        id: "s3-slow-upload",
        payloadBytes: 0,
        memoryBytes: BOUNDS.fileMemoryBytes,
        action: async (report) => {
          const thread = await lane.session.createThread("s3-slow-upload");
          const uploads = files(2, 500 * MIB).map((file) => upload(lane, thread, file));
          await uploadAll(uploads, report);
          return true;
        },
      });
      check("s3-slow-upload", slow.findings);
    });
    check("s3-close", closed);
  } finally {
    await s3.stop();
  }
});
