import { describe, expect, it } from "bun:test";
import { access, chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Panic, Result } from "better-result";

import { sha256 } from "../src/workflow-definition";
import {
  decodeWorkflowSandboxOutputLine,
  startWorkflowSandbox as startWorkflowSandboxResult,
  type WorkflowSandboxRun,
  type WorkflowSandboxRuntimeProbes,
} from "../src/workflow-sandbox";
import { compileWorkflowSourceResult } from "../src/workflow-source-compiler";
import type { JsonValue } from "../src/workflow-domain";

function compileWorkflow(sourceText: string) {
  return compileWorkflowSourceResult(sourceText, sha256(sourceText)).unwrap();
}

function startWorkflowSandbox(
  input: Omit<Parameters<typeof startWorkflowSandboxResult>[0], "onCall" | "callSites"> & {
    callSites?: Parameters<typeof startWorkflowSandboxResult>[0]["callSites"];
    onCall(
      call: Parameters<Parameters<typeof startWorkflowSandboxResult>[0]["onCall"]>[0],
    ): Promise<JsonValue>;
  },
) {
  return startWorkflowSandboxResult({
    callSites: [],
    ...input,
    onCall: async (call) => Result.ok(await input.onCall(call)),
  });
}

function source(runBody: string): string {
  return `import { defineWorkflow } from "@lilac/workflow";
export default defineWorkflow({
  name: "sandbox-test",
  description: "Sandbox test",
  input: { type: "object", properties: {} },
  resources: { agents: { maxConcurrent: 2, maxTotal: 10 }, waits: ["reply", "sleep"] },
  async run({ args, agent, parallel, pipeline, phase, waitForReply, sleep }) { ${runBody} },
});`;
}

async function sandboxResult(sandbox: WorkflowSandboxRun): Promise<JsonValue> {
  const result = await sandbox.result;
  if (result.status === "error") throw result.error;
  return result.value;
}

describe("workflow sandbox wire boundary", () => {
  it("reports malformed child output", async () => {
    const malformedOutput = await decodeWorkflowSandboxOutputLine('{"type":"result"');
    expect(malformedOutput.status).toBe("error");
    if (malformedOutput.status === "error") {
      expect(malformedOutput.error.message).toBe("Workflow sandbox emitted malformed JSON");
    }
  });
});

function composedSource(): string {
  return `import { defineWorkflow } from "@lilac/workflow";
const PREFIX = "helper";
async function invoke(agent, value) {
  return await agent(PREFIX + ":" + value);
}
export default defineWorkflow({
  name: "sandbox-test",
  description: "Sandbox test",
  input: { type: "object", properties: {} },
  resources: { agents: { maxConcurrent: 1, maxTotal: 1 }, waits: [] },
  async run({ agent }) { return await invoke(agent, "called"); },
});`;
}

async function execute(runBody: string) {
  const workflowSource = source(runBody);
  const calls: Array<{ kind: string; phase: string | null; path: string; input: unknown }> = [];
  const sandbox = startWorkflowSandbox({
    ...compileWorkflow(workflowSource),
    args: {},
    onCall: async (call) => {
      calls.push(call);
      if (call.kind !== "agent") return null;
      const input = call.input;
      return typeof input === "object" && input !== null && "prompt" in input
        ? String(input.prompt)
        : "missing";
    },
  });
  return { result: await sandboxResult(sandbox), calls };
}

function controlledRuntime(
  input: {
    exitOnSigterm?: boolean;
    refuseSigkill?: boolean;
    immediateSleep?: boolean;
    controlledSleep?: boolean;
    stdinEndFailure?: Error;
    pendingFlush?: boolean;
    sigtermFailure?: Error;
    sigkillFailure?: Error;
    sleepFailure?: Error;
  } = {},
) {
  let spawnCount = 0;
  let spawnCommand: string[] = [];
  let closed = false;
  let settled = false;
  let resolveExit: (exitCode: number) => void = () => {};
  let stdoutController: ReadableStreamDefaultController<Uint8Array> | undefined;
  let stderrController: ReadableStreamDefaultController<Uint8Array> | undefined;
  const writes: string[] = [];
  const killSignals: Array<"SIGTERM" | "SIGKILL"> = [];
  const sleepResolvers: Array<() => void> = [];
  const sigtermSent = Promise.withResolvers<void>();
  const sigkillSent = Promise.withResolvers<void>();
  const exited = new Promise<number>((resolve) => {
    resolveExit = resolve;
  });
  const close = (): void => {
    if (closed) return;
    closed = true;
    stdoutController?.close();
    stderrController?.close();
  };
  const exit = (exitCode: number): void => {
    if (settled) return;
    settled = true;
    close();
    resolveExit(exitCode);
  };
  const runtime: WorkflowSandboxRuntimeProbes = {
    spawn: (command) => {
      spawnCount += 1;
      spawnCommand = [...command];
      return {
        stdin: {
          write: (value) => {
            writes.push(value);
          },
          end: () => {
            if (input.stdinEndFailure) throw input.stdinEndFailure;
            if (input.pendingFlush) return new Promise<void>(() => {});
          },
        },
        stdout: new ReadableStream<Uint8Array>({
          start: (controller) => {
            stdoutController = controller;
          },
        }),
        stderr: new ReadableStream<Uint8Array>({
          start: (controller) => {
            stderrController = controller;
          },
        }),
        exited,
        kill: (signal) => {
          killSignals.push(signal);
          if (signal === "SIGTERM") sigtermSent.resolve();
          else sigkillSent.resolve();
          const failure = signal === "SIGTERM" ? input.sigtermFailure : input.sigkillFailure;
          if (failure) throw failure;
          if ((signal === "SIGKILL" && !input.refuseSigkill) || input.exitOnSigterm) {
            exit(signal === "SIGKILL" ? 137 : 143);
          }
        },
      };
    },
    sleep: input.sleepFailure
      ? async () => {
          throw input.sleepFailure;
        }
      : input.controlledSleep
        ? () => new Promise<void>((resolve) => sleepResolvers.push(resolve))
        : input.immediateSleep
          ? async () => {}
          : Bun.sleep,
  };
  return {
    runtime,
    writes,
    killSignals,
    sigtermSent: sigtermSent.promise,
    sigkillSent: sigkillSent.promise,
    advanceSleep: () => sleepResolvers.shift()?.(),
    get spawnCount() {
      return spawnCount;
    },
    spawnCommand: () => spawnCommand,
    emit: (message: JsonValue) => {
      stdoutController?.enqueue(new TextEncoder().encode(`${JSON.stringify(message)}\n`));
    },
    failStdout: (error: Error) => stdoutController?.error(error),
    failStderr: (error: Error) => {
      stderrController?.error(error);
      stderrController = undefined;
    },
    emitStdout: (bytes: Uint8Array) => stdoutController?.enqueue(bytes),
    emitStderr: (bytes: Uint8Array) => stderrController?.enqueue(bytes),
    exit,
  };
}

describe("workflow sandbox process protocol", () => {
  it("spawns the current Bun executable directly and writes one start message", async () => {
    const fake = controlledRuntime();
    const sandbox = startWorkflowSandbox({
      source: "compiled source",
      args: { value: 7 },
      onCall: async () => null,
      runtimeProbes: fake.runtime,
    });

    expect(fake.spawnCommand()).toEqual([
      process.execPath,
      "--smol",
      expect.stringMatching(/workflow-sandbox-child\.js$/u),
    ]);
    expect(fake.writes).toHaveLength(1);
    expect(JSON.parse(fake.writes[0] ?? "")).toEqual({
      type: "start",
      source: "compiled source",
      callSites: [],
      args: { value: 7 },
    });

    fake.emit({ type: "result", result: { ok: true } });
    fake.exit(0);
    await expect(sandboxResult(sandbox)).resolves.toEqual({ ok: true });
    expect(fake.writes).toHaveLength(1);
  });

  it("rejects forged call kinds at the parent manifest boundary", async () => {
    const fake = controlledRuntime({ exitOnSigterm: true });
    const workflowSource = source('return await agent("approved");');
    const compiled = compileWorkflow(workflowSource);
    const approved = compiled.callSites[0];
    if (!approved) throw new Error("Expected compiled call site");
    const sandbox = startWorkflowSandbox({
      ...compiled,
      args: {},
      onCall: async () => {
        throw new Error("forged call reached the host");
      },
      runtimeProbes: fake.runtime,
    });
    fake.emit({
      type: "call",
      id: 1,
      kind: "sleep",
      callSiteId: approved.callSiteId,
      occurrence: 0,
      path: `root:${approved.callSiteId}:0`,
      parentPath: null,
      phase: null,
      depth: 0,
      input: { prompt: "forged", options: {} },
    });

    await expect(sandboxResult(sandbox)).rejects.toThrow("emitted unapproved call site");
    expect(fake.killSignals).toEqual(["SIGTERM"]);
  });

  it("awaits host-defect termination before preserving Panic identity", async () => {
    const fake = controlledRuntime({ refuseSigkill: true, controlledSleep: true });
    const workflowSource = source('return await agent("approved");');
    const compiled = compileWorkflow(workflowSource);
    const approved = compiled.callSites[0];
    if (!approved) throw new Error("Expected compiled call site");
    const panic = new Panic({ message: "workflow host callback defect" });
    const sandbox = startWorkflowSandbox({
      ...compiled,
      args: {},
      onCall: async () => {
        throw panic;
      },
      runtimeProbes: fake.runtime,
    });
    let settled = false;
    void sandbox.result.then(
      () => {
        settled = true;
      },
      () => {
        settled = true;
      },
    );
    fake.emit({
      type: "call",
      id: 1,
      kind: "agent",
      callSiteId: approved.callSiteId,
      occurrence: 0,
      path: `root:${approved.callSiteId}:0`,
      parentPath: null,
      phase: null,
      depth: 0,
      input: { prompt: "approved", options: { profile: "general" } },
    });

    await fake.sigtermSent;
    expect(settled).toBe(false);
    fake.advanceSleep();
    await fake.sigkillSent;
    expect(settled).toBe(false);
    fake.exit(137);
    await expect(sandbox.result).rejects.toBe(panic);
  });

  it("keeps the order of large messages that a program sends at once", async () => {
    const workflowSource = source(
      `return (await pipeline(
        Array.from({ length: 40 }, (_, index) => index),
        async (index) => agent(String(index % 10).repeat(300_000), { profile: "general" }),
        { concurrency: 40 },
      )).length;`,
    );
    const prompts: JsonValue[] = [];
    const sandbox = startWorkflowSandbox({
      ...compileWorkflow(workflowSource),
      args: {},
      onCall: async (call) => {
        if (call.kind === "agent") prompts.push(call.input);
        return null;
      },
    });

    expect(await sandboxResult(sandbox)).toBe(40);
    expect(prompts).toEqual(
      Array.from({ length: 40 }, (_, index) => ({
        prompt: String(index % 10).repeat(300_000),
        options: { profile: "general" },
      })),
    );
  });

  it("limits each message of a child and not all of them together", async () => {
    const workflowSource = source(
      `return (await pipeline(
        Array.from({ length: 20 }, (_, index) => index),
        async () => agent("x".repeat(1_000_000), { profile: "general" }),
        { concurrency: 20 },
      )).length;`,
    );
    const sandbox = startWorkflowSandbox({
      ...compileWorkflow(workflowSource),
      args: {},
      onCall: async () => null,
    });
    expect(await sandboxResult(sandbox)).toBe(20);

    const fake = controlledRuntime({ exitOnSigterm: true });
    const oversized = startWorkflowSandbox({
      source: "unused",
      args: {},
      onCall: async () => null,
      runtimeProbes: fake.runtime,
    });
    fake.emitStdout(new Uint8Array(16 * 1024 * 1024 + 64 * 1024 + 1).fill(0x61));
    await expect(sandboxResult(oversized)).rejects.toThrow("stdout exceeded limit");
  });

  it("carries a value of 16 MiB in both directions", async () => {
    const value = "x".repeat(16 * 1024 * 1024 - 2);
    const workflowSource = source(`return await agent("go", { profile: "general" });`);
    const sandbox = startWorkflowSandbox({
      ...compileWorkflow(workflowSource),
      args: {},
      onCall: async () => value,
    });

    expect((await sandboxResult(sandbox)) === value).toBe(true);
  }, 30_000);

  it("fails a program that returns a value nested too deeply to be read again", async () => {
    const run = (levels: number) => {
      const workflowSource = source(
        `let value = 1;
        for (let level = 0; level < ${levels}; level++) value = { value };
        return value;`,
      );
      return startWorkflowSandbox({
        ...compileWorkflow(workflowSource),
        args: {},
        onCall: async () => null,
      }).result;
    };

    expect((await run(900)).status).toBe("ok");
    // The schema overflows the stack at about 10,000 levels, and the reader of the stored run before it.
    for (const levels of [8_500, 20_000])
      expect(await run(levels)).toMatchObject({
        status: "error",
        error: { message: "Workflow sandbox emitted an invalid protocol message" },
      });
  });

  it("accepts calls from 64 nested levels", async () => {
    const phases = `
      const nest = async (level) =>
        level === 0 ? "deepest" : phase("level", () => nest(level - 1));
      return await nest(64);`;
    const pipelines = `
      const nest = async (level) =>
        level === 0 ? "deepest" : (await pipeline([level], () => nest(level - 1)))[0];
      return await nest(64);`;
    for (const body of [phases, pipelines]) {
      const workflowSource = source(body);
      const depths: number[] = [];
      const sandbox = startWorkflowSandbox({
        ...compileWorkflow(workflowSource),
        args: {},
        onCall: async (call) => {
          depths.push(call.depth);
          return null;
        },
      });

      expect(await sandboxResult(sandbox)).toBe("deepest");
      expect(depths).toHaveLength(64);
    }
  });

  it("terminates a child whose stderr exceeds its diagnostic limit", async () => {
    const fake = controlledRuntime({ exitOnSigterm: true });
    const sandbox = startWorkflowSandbox({
      source: "unused",
      args: {},
      onCall: async () => null,
      runtimeProbes: fake.runtime,
    });
    fake.emitStderr(new Uint8Array(16 * 1024 + 1));

    await expect(sandboxResult(sandbox)).rejects.toThrow("stderr exceeded limit");
  });

  it("keeps a failing stderr handled after the protocol already failed", async () => {
    const fake = controlledRuntime();
    const sandbox = startWorkflowSandbox({
      source: "unused",
      args: {},
      onCall: async () => null,
      runtimeProbes: fake.runtime,
    });
    fake.emitStdout(new TextEncoder().encode("not json\n"));
    await fake.sigtermSent;
    fake.failStderr(new Error("stderr pipe failed"));
    // Bun fails the running test when nobody handles a rejection.
    await new Promise<void>((resolve) => setImmediate(resolve));
    fake.exit(143);

    await expect(sandboxResult(sandbox)).rejects.toThrow("malformed JSON");
  });
});

describe("workflow sandbox cancellation", () => {
  it("does not spawn for a pre-aborted signal and returns shared settled cancellation", async () => {
    const controller = new AbortController();
    controller.abort("already cancelled");
    const fake = controlledRuntime();
    const sandbox = startWorkflowSandbox({
      source: "unused",
      args: {},
      signal: controller.signal,
      onCall: async () => null,
      runtimeProbes: fake.runtime,
    });
    const first = sandbox.cancel();
    const second = sandbox.cancel();

    expect(first).toBe(second);
    await expect(first).resolves.toMatchObject({ status: "ok" });
    const cancelled = await sandbox.result;
    expect(cancelled.status).toBe("error");
    if (cancelled.status === "error")
      expect(cancelled.error.message).toBe("Workflow sandbox cancelled");
    expect(fake.spawnCount).toBe(0);
    expect(fake.killSignals).toHaveLength(0);
  });

  it("sends SIGTERM, escalates to SIGKILL, and shares cancellation", async () => {
    const fake = controlledRuntime();
    const sandbox = startWorkflowSandbox({
      source: "while (true) {}",
      args: {},
      onCall: async () => null,
      runtimeProbes: fake.runtime,
    });
    const first = sandbox.cancel();
    const second = sandbox.cancel();

    expect(first).toBe(second);
    await expect(first).resolves.toMatchObject({ status: "ok" });
    await expect(sandboxResult(sandbox)).rejects.toThrow(/cancelled/u);
    expect(fake.killSignals).toEqual(["SIGTERM", "SIGKILL"]);
  });

  it("signals the child although it has already closed its stdin", async () => {
    const fake = controlledRuntime({
      exitOnSigterm: true,
      stdinEndFailure: new Error("EPIPE: broken pipe, write"),
    });
    const sandbox = startWorkflowSandbox({
      source: "while (true) {}",
      args: {},
      onCall: async () => null,
      runtimeProbes: fake.runtime,
    });

    await expect(sandbox.cancel()).resolves.toMatchObject({ status: "ok" });
    expect(fake.killSignals).toEqual(["SIGTERM"]);
    await expect(sandboxResult(sandbox)).rejects.toThrow("cancelled");
  });

  it("captures signal and deadline failures while continuing forced cleanup", async () => {
    const fake = controlledRuntime({
      sigtermFailure: new Error("SIGTERM failed"),
      sleepFailure: new Error("deadline failed"),
    });
    const sandbox = startWorkflowSandbox({
      source: "while (true) {}",
      args: {},
      onCall: async () => null,
      runtimeProbes: fake.runtime,
    });

    const cancelled = await sandbox.cancel();
    expect(cancelled.status).toBe("error");
    if (cancelled.status === "error") {
      expect(cancelled.error.message).toContain("SIGTERM failed");
      expect(cancelled.error.message).toContain("deadline failed");
    }
    expect(fake.killSignals).toEqual(["SIGTERM", "SIGKILL"]);
    await sandbox.result;
  });

  it("preserves cleanup Panic after attempting the remaining termination steps", async () => {
    const panic = new Panic({ message: "stdin cleanup defect" });
    const fake = controlledRuntime({ stdinEndFailure: panic, immediateSleep: true });
    const sandbox = startWorkflowSandbox({
      source: "while (true) {}",
      args: {},
      onCall: async () => null,
      runtimeProbes: fake.runtime,
    });

    const outcomes = Promise.allSettled([sandbox.cancel(), sandbox.result]);
    const [cancelled, result] = await outcomes;
    expect(cancelled).toEqual({ status: "rejected", reason: panic });
    expect(fake.killSignals).toEqual(["SIGTERM", "SIGKILL"]);
    expect(result).toEqual({ status: "rejected", reason: panic });
  });

  it("settles cancellation even when SIGKILL fails and the child stays alive", async () => {
    const fake = controlledRuntime({
      sigkillFailure: new Error("kill failed"),
      pendingFlush: true,
      immediateSleep: true,
    });
    const sandbox = startWorkflowSandbox({
      source: "",
      args: {},
      onCall: async () => null,
      runtimeProbes: fake.runtime,
    });
    const cancelled = await sandbox.cancel();
    expect(cancelled.isErr() && cancelled.error.message).toContain("kill failed");
    await expect(sandboxResult(sandbox)).rejects.toThrow("kill failed");
    fake.exit(137);
  });

  it("settles forced cleanup when stdout fails during an abort", async () => {
    const panic = new Panic({ message: "SIGKILL defect" });
    const fake = controlledRuntime({ sigkillFailure: panic, controlledSleep: true });
    const controller = new AbortController();
    const sandbox = startWorkflowSandbox({
      source: "",
      args: {},
      onCall: async () => null,
      signal: controller.signal,
      runtimeProbes: fake.runtime,
    });
    const outcome = Promise.allSettled([sandbox.result]);
    controller.abort();
    await fake.sigtermSent;
    fake.failStdout(new Error("stdout failed"));
    fake.advanceSleep();
    await fake.sigkillSent;
    fake.advanceSleep();
    expect(await outcome).toEqual([{ status: "rejected", reason: panic }]);
  });

  it("reports a child that survives SIGKILL", async () => {
    const fake = controlledRuntime({ refuseSigkill: true, immediateSleep: true });
    const sandbox = startWorkflowSandbox({
      source: "while (true) {}",
      args: {},
      onCall: async () => null,
      runtimeProbes: fake.runtime,
    });

    const cancelled = await sandbox.cancel();
    expect(cancelled.isErr() && cancelled.error.message).toContain("did not exit within 3000ms");
    await expect(sandboxResult(sandbox)).rejects.toThrow("did not exit within 3000ms");
    fake.exit(137);
  });

  it("cancels a busy child from an AbortSignal", async () => {
    const workflowSource = source("while (true) {} ");
    const controller = new AbortController();
    const sandbox = startWorkflowSandbox({
      ...compileWorkflow(workflowSource),
      args: {},
      signal: controller.signal,
      onCall: async () => null,
    });
    // test-wait-justification: lets the real child process enter CPU-bound work before sending its abort signal
    await Bun.sleep(50);
    controller.abort();

    await expect(sandboxResult(sandbox)).rejects.toThrow(/cancelled/u);
  }, 5_000);
});

describe("workflow sandbox runtime", () => {
  it("rejects concurrent reuse of one helper host-call site", async () => {
    const workflowSource = `import { defineWorkflow } from "@lilac/workflow";
async function invoke(agent, prompt) { return await agent(prompt); }
export default defineWorkflow({
  name: "sandbox-test",
  description: "Sandbox test",
  input: { type: "object", properties: {} },
  resources: { agents: { maxConcurrent: 2, maxTotal: 2 }, waits: [] },
  async run({ agent }) { return await Promise.all([invoke(agent, "a"), invoke(agent, "b")]); },
});`;
    const sandbox = startWorkflowSandbox({
      ...compileWorkflow(workflowSource),
      args: {},
      onCall: async () => {
        // test-wait-justification: keeps the first host call active so concurrent call-site reuse is observable
        await Bun.sleep(20);
        return "completed";
      },
    });

    await expect(sandboxResult(sandbox)).rejects.toThrow("Concurrent workflow call-site reuse");
  });

  it("rejects a forged call-site ID inside the child boundary", async () => {
    const workflowSource = source('return await agent("approved");');
    const compiled = compileWorkflow(workflowSource);
    const approved = compiled.callSites[0];
    if (!approved) throw new Error("Expected compiled call site");
    const forged = compiled.source.replace(approved.callSiteId, `wfcs:${"0".repeat(32)}`);
    const sandbox = startWorkflowSandbox({
      source: forged,
      callSites: compiled.callSites,
      args: {},
      onCall: async () => {
        throw new Error("forged call escaped child boundary");
      },
    });

    await expect(sandboxResult(sandbox)).rejects.toThrow("attempted unapproved call site");
  });

  it("protects transport primordials and exposes only deterministic globals", async () => {
    const { result, calls } = await execute(`
      const protectedValues = [];
      for (const mutate of [
        () => { JSON.stringify = () => '{"type":"result","result":"forged"}'; },
        () => { Map.prototype.get = () => "forged"; },
        () => { Object.prototype.toJSON = () => ({ type: "result", result: "forged" }); },
      ]) {
        try { mutate(); protectedValues.push(false); } catch { protectedValues.push(true); }
      }
      const agentResult = await agent("transport-safe");
      return {
        protectedValues,
        agentResult,
        intl: typeof Intl,
        abortSignal: typeof AbortSignal,
        atomics: typeof Atomics,
        sharedArrayBuffer: typeof SharedArrayBuffer,
      };
    `);

    expect(result).toEqual({
      protectedValues: [true, true, true],
      agentResult: "transport-safe",
      intl: "undefined",
      abortSignal: "undefined",
      atomics: "undefined",
      sharedArrayBuffer: "undefined",
    });
    expect(calls.filter((call) => call.kind === "agent")).toHaveLength(1);
  });

  it("executes instrumented host calls through same-file helpers deterministically", async () => {
    const workflowSource = composedSource();
    const executeHelper = async () => {
      const calls: Array<{ callSiteId: string; path: string; prompt: string }> = [];
      const sandbox = startWorkflowSandbox({
        ...compileWorkflow(workflowSource),
        args: {},
        onCall: async (call) => {
          const input = call.input;
          const prompt =
            typeof input === "object" && input !== null && "prompt" in input
              ? String(input.prompt)
              : "missing";
          calls.push({ callSiteId: call.callSiteId, path: call.path, prompt });
          return prompt;
        },
      });
      return { result: await sandboxResult(sandbox), calls };
    };

    const first = await executeHelper();
    const replay = await executeHelper();
    expect(first.result).toBe("helper:called");
    expect(first.calls).toEqual([
      {
        callSiteId: expect.stringMatching(/^wfcs:[a-f0-9]{32}$/u),
        path: expect.stringMatching(/^root:wfcs:[a-f0-9]{32}:0$/u),
        prompt: "helper:called",
      },
    ]);
    expect(replay).toEqual(first);
  });

  it("locks globals before evaluating direct compiled workflow source", async () => {
    const sandbox = startWorkflowSandbox({
      source: `
        const capturedTopLevelThis = this;
        const capturedBun = Bun;
        const capturedProcess = process;
        const capturedDate = Date;
        const escapeUnavailable = (constructor) => {
          try {
            return constructor("return this")() === undefined;
          } catch {
            return true;
          }
        };
        const evaluation = {
          topLevelThisUnavailable: capturedTopLevelThis === undefined,
          bunUnavailable: capturedBun === undefined,
          processUnavailable: capturedProcess === undefined,
          dateUnavailable: capturedDate === undefined,
          objectConstructorEscapeUnavailable: escapeUnavailable(({}).constructor?.constructor),
          functionConstructorEscapeUnavailable: escapeUnavailable((function () {}).constructor),
        };
        globalThis.__lilacWorkflow = {
          async run() {
            return { ...evaluation, transport: "ok" };
          },
        };
      `,
      args: {},
      onCall: async () => null,
    });

    await expect(sandboxResult(sandbox)).resolves.toEqual({
      topLevelThisUnavailable: true,
      bunUnavailable: true,
      processUnavailable: true,
      dateUnavailable: true,
      objectConstructorEscapeUnavailable: true,
      functionConstructorEscapeUnavailable: true,
      transport: "ok",
    });
  });

  it("does not resolve Bun from a hostile PATH", async () => {
    const directory = await mkdtemp(join(tmpdir(), "lilac-hostile-path-"));
    const sentinel = join(directory, "launcher-ran");
    const fakeBun = join(directory, "bun");
    const originalPath = process.env.PATH;
    try {
      await writeFile(fakeBun, `#!/bin/sh\ntouch ${JSON.stringify(sentinel)}\nexit 99\n`);
      await chmod(fakeBun, 0o755);
      process.env.PATH = directory;

      await expect(execute("return 42;")).resolves.toMatchObject({ result: 42 });
      expect(
        await access(sentinel).then(
          () => true,
          () => false,
        ),
      ).toBe(false);
    } finally {
      if (originalPath === undefined) delete process.env.PATH;
      else process.env.PATH = originalPath;
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("supports branches, loops, pipelines, parallel calls, phases, and stable call sites", async () => {
    const runBody = `
      const prefix = args.missing ? "bad" : "item";
      const loop = [];
      for (let i = 0; i < 2; i++) loop.push(await agent(prefix + i));
      const piped = await phase("verify", () => pipeline([2, 3], (item) => agent("p" + item), { concurrency: 2 }));
      const joined = await parallel([agent("a"), agent("b")]);
      return { loop, piped, joined };
    `;
    const first = await execute(runBody);
    const second = await execute(runBody);
    expect(first.result).toEqual({
      loop: ["item0", "item1"],
      piped: ["p2", "p3"],
      joined: ["a", "b"],
    });
    expect(first.calls.some((call) => call.kind === "pipeline")).toBe(true);
    expect(first.calls.some((call) => call.kind === "parallel")).toBe(true);
    expect(first.calls.filter((call) => call.phase === "verify")).toHaveLength(3);
    expect(first.calls.map((call) => call.path)).toEqual(second.calls.map((call) => call.path));
  });

  it("lets a workflow catch an agent that fails before the host answers parallel", async () => {
    const workflowSource = source(`
      const twoSteps = async () => { await agent("first step"); return await agent("second step"); };
      let caught = null;
      try { await parallel([agent("broken"), twoSteps()]); } catch (error) { caught = error.message; }
      return [caught, await agent("after")];
    `);
    // The sandbox has seen the failure when it asks for the second step.
    const failureSeen = Promise.withResolvers<void>();
    const sandbox = startWorkflowSandboxResult({
      ...compileWorkflow(workflowSource),
      args: {},
      onCall: async (call) => {
        if (call.kind === "parallel") {
          await failureSeen.promise;
          return Result.ok(null);
        }
        const text = JSON.stringify(call.input);
        if (text.includes("second step")) failureSeen.resolve();
        if (text.includes("broken")) return Result.err(new Error("agent failed"));
        return Result.ok(text.includes("after") ? "after" : null);
      },
    });
    await expect(sandboxResult(sandbox)).resolves.toEqual(["agent failed", "after"]);
  });

  it("transports reply and sleep host calls through NDJSON", async () => {
    const workflowSource = source(`
      const reply = await waitForReply({ messageId: "anchor", timeoutMs: 1000 });
      const slept = await sleep(25);
      return { reply, slept };
    `);
    const calls: string[] = [];
    const sandbox = startWorkflowSandbox({
      ...compileWorkflow(workflowSource),
      args: {},
      onCall: async (call): Promise<JsonValue> => {
        calls.push(call.kind);
        if (call.kind === "waitForReply") return { text: "continue" };
        return { kind: "sleep" };
      },
    });
    await expect(sandboxResult(sandbox)).resolves.toEqual({
      reply: { text: "continue" },
      slept: { kind: "sleep" },
    });
    expect(calls).toEqual(["waitForReply", "sleep"]);
  });

  it("cuts a long host error so the workflow can handle or rethrow it", async () => {
    const failure = "x".repeat(40_000);
    const run = (body: string) => {
      const workflowSource = source(body);
      return startWorkflowSandboxResult({
        ...compileWorkflow(workflowSource),
        args: {},
        onCall: async () => Result.err(new Error(failure)),
      });
    };
    const agentCall = 'await agent("work", { profile: "general" });';

    await expect(
      sandboxResult(
        run(`try { ${agentCall} } catch (error) { return error.message.length; } return null;`),
      ),
    ).resolves.toBe(16_384);
    await expect(
      sandboxResult(
        run(`try { ${agentCall} } catch (error) { throw new Error("wrapped " + error.message); }`),
      ),
    ).rejects.toThrow(/^wrapped x+$/u);
  });

  it("hides process/runtime/dynamic-code globals and denies randomness", async () => {
    const { result } = await execute(`
      const constructor = Object.getPrototypeOf(async function() {}).constructor;
      return {
        bun: typeof globalThis.Bun,
        process: typeof globalThis.process,
        fetch: typeof globalThis.fetch,
        worker: typeof globalThis.Worker,
        crypto: typeof globalThis.crypto,
        global: typeof global,
        require: typeof require,
        randomDenied: (() => { try { Math.random(); return false; } catch { return true; } })(),
        constructorDenied: constructor === undefined,
      };
    `);
    expect(result).toEqual({
      bun: "undefined",
      process: "undefined",
      fetch: "undefined",
      worker: "undefined",
      crypto: "undefined",
      global: "undefined",
      require: "undefined",
      randomDenied: true,
      constructorDenied: true,
    });
  });

  it("kills non-terminating JavaScript when cancelled", async () => {
    const workflowSource = source("while (true) {} ");
    const controller = new AbortController();
    const sandbox = startWorkflowSandbox({
      ...compileWorkflow(workflowSource),
      args: {},
      signal: controller.signal,
      onCall: async () => null,
    });

    controller.abort();
    await expect(sandboxResult(sandbox)).rejects.toThrow("cancelled");
  }, 5_000);
});
