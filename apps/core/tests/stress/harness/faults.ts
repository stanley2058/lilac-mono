import type { ModelPacing, ModelRequest } from "../../e2e/harness";
import { BOUNDS, type Report, type StressCase } from "./audit";
import { poll, type StressCore } from "./core";
import { payload } from "./payload";

export async function start(core: StressCore, report: Report): Promise<void> {
  if (await core.launch(BOUNDS.crashRestartMs)) return;
  report(
    "POISON",
    `Core was not ready ${BOUNDS.crashRestartMs} ms after a crash: ${await core.log()}`,
  );
}

export async function stop(core: StressCore, report: Report): Promise<void> {
  const { ms, code } = await core.terminate();
  if (ms > BOUNDS.shutdownMs || code !== 0)
    report(
      "SHUTDOWN",
      `SIGTERM took ${Math.round(ms)} ms and exited with ${code}: ${await core.log()}`,
    );
}

export async function crash(core: StressCore, report: Report): Promise<void> {
  await core.kill();
  await start(core, report);
}

/** After a crash the history ends with a user message from Core, so the step count starts again. */
function calledTool(request: ModelRequest): boolean {
  return request.messages.some((message) => message.role === "tool");
}

/** A tool call that has an effect, then a reply that takes about `durationMs` to arrive. */
export function work(id: string, durationMs: number): StressCase {
  const expected = payload("paragraphs", 256 * 1024);
  const pace: ModelPacing = { delta: 256, durationMs };
  return {
    id,
    expected,
    // A call that the crash ended is made again.
    modelCalls: 3,
    budgetMs: 90_000,
    script: (request) =>
      calledTool(request)
        ? { text: expected.text, pace }
        : { toolCalls: [{ name: "bash", args: { command: `echo ran >> ${id}.txt` } }] },
  };
}

/** Waits for the model call that follows the tool call. */
export async function replyRequested(core: StressCore, id: string): Promise<void> {
  const answering = () =>
    core.model.forScenario(id).some(({ request }) => request.messages.at(-1)?.role === "tool");
  if (!(await poll(answering, 30_000))) throw new Error("The model was not asked for the reply");
}

/** A reply from Redis that hands out a piece from the middle of what `work` answers. */
export function handsOutPiece(reply: string, before: string): boolean {
  const received = before + reply;
  return received.includes("evt.native.output") && received.includes("[r0002000 ");
}

/** The reply that follows it, which lets Core start with that piece. */
export function letsPieceStart(): (reply: string, before: string) => boolean {
  let handedOut = false;
  return (reply, before) => {
    if (handedOut) return reply.includes("invoke");
    handedOut = handsOutPiece(reply, before);
    return false;
  };
}

/** The reply that tells Core that Redis has its request. */
export function acceptsPublication(reply: string): boolean {
  return reply.includes("\r\npublished\r\n");
}

/** Waits until a run that has not ended has stored `text` in what a restart continues from. */
export async function checkpointed(core: StressCore, text: string): Promise<void> {
  const stored = () =>
    core.read("request-delivery.db", (db) =>
      db
        .query(
          `SELECT 1 FROM agent_run_wal_events JOIN agent_run_wal_heads USING (request_delivery_id)
           WHERE state = 'active' AND event_kind = 'checkpoint' AND instr(payload_json, ?)`,
        )
        .get(text),
    ) !== null;
  if (!(await poll(stored, 20_000))) throw new Error(`Core did not store ${text}`);
}
