import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { MockLanguageModelV4 } from "ai/test";
import { expect, test } from "bun:test";
import {
  completed,
  createNativeIntegrationFixture,
  integrationValue,
  nativeFixtureTextResponse,
  nativePrompt,
} from "./integration-fixture";

test.each(["success", "error", "cancel"] as const)(
  "custom command publishes durable running and settled activity on %s",
  async (outcome) => {
    let commandModule: { release: { resolve: () => void } } | undefined;
    const modelPrompts: string[] = [];
    const fixture = await createNativeIntegrationFixture({
      realBus: true,
      prepare: async ({ dataDir }) => {
        const directory = path.join(dataDir, "cmds", "activity-fixture");
        await mkdir(directory, { recursive: true });
        await writeFile(
          path.join(directory, "def.json"),
          JSON.stringify({
            name: "activity-fixture",
            description: "Controlled integration command",
            args: [],
          }),
        );
        const entrypoint = path.join(directory, "index.ts");
        await writeFile(
          entrypoint,
          `
export const release = Promise.withResolvers();
export async function execute(_args, context) {
  await Promise.race([release.promise, new Promise(resolve => {
    if (context.abortSignal.aborted) return resolve();
    context.abortSignal.addEventListener("abort", resolve, { once: true });
  })]);
  ${outcome === "error" ? 'throw new Error("Controlled command failure");' : 'return { type: "text", value: "Controlled command result" };'}
}
`,
        );
        commandModule = await import(pathToFileURL(entrypoint).href);
      },
      model: new MockLanguageModelV4({
        doStream: async ({ prompt }) => {
          modelPrompts.push(JSON.stringify(prompt));
          return nativeFixtureTextResponse("Command handled.");
        },
      }),
    });
    try {
      const client = fixture.connect().client;
      const thread = await client.threads.create({
        commandId: crypto.randomUUID(),
        title: "Command activity",
      });
      const events = await client.threads.watch({ threadId: thread.id });
      await events.next();
      const running = Promise.withResolvers<void>();
      const activityStates: string[] = [];
      let terminalSeen = false;
      const observe = (async () => {
        for await (const event of events) {
          const changes =
            event.kind === "update"
              ? event.update.changes
              : event.kind === "replay" && event.reply.kind === "delta"
                ? event.reply.changes
                : [];
          for (const change of changes) {
            if (change.kind !== "set-part" || change.part.type !== "data-activity") continue;
            expect(change.part.data.label).toContain("activity-fixture");
            activityStates.push(change.part.data.state);
            if (change.part.data.state === "running") running.resolve();
          }
          terminalSeen ||= changes.some(
            (change) => change.kind === "turn-state" && change.state !== "running",
          );
          if (terminalSeen && activityStates.some((state) => state !== "running")) return;
        }
      })();
      const receipt = await client.inputs.submit({
        ...nativePrompt(thread.id, "Handle the command result"),
        command: { id: "custom:activity-fixture", arguments: "" },
      });
      await running.promise;
      const active = await client.threads.sync({ threadId: thread.id });
      expect(JSON.stringify(active)).toContain('"state":"running"');
      if (outcome === "cancel")
        await client.runs.cancel({
          threadId: thread.id,
          commandId: crypto.randomUUID(),
          historyGeneration: 0,
        });
      else commandModule?.release.resolve();
      await observe;
      if (outcome !== "cancel") await completed(fixture.store, receipt.inputId);
      expect(activityStates).toEqual(["running", outcome === "success" ? "complete" : "failed"]);
      const replay = await fixture.connect().client.threads.sync({ threadId: thread.id });
      expect(JSON.stringify(replay)).toContain("activity-fixture");
      expect(modelPrompts).toHaveLength(outcome === "success" ? 1 : 0);
      if (outcome === "success") expect(modelPrompts[0]).toContain("Controlled command result");
      expect(fixture.fatalErrors).toEqual([]);
    } finally {
      commandModule?.release.resolve();
      await fixture.close();
    }
  },
);

test("custom command submissions with invalid arguments are rejected before admission", async () => {
  const fixture = await createNativeIntegrationFixture({
    realBus: true,
    prepare: async ({ dataDir }) => {
      const directory = path.join(dataDir, "cmds", "typed-fixture");
      await mkdir(directory, { recursive: true });
      await writeFile(
        path.join(directory, "def.json"),
        JSON.stringify({
          name: "typed-fixture",
          description: "Typed integration command",
          args: [
            { key: "count", type: "number", required: true },
            { key: "mode", type: "string", choices: ["single", "spread"] },
          ],
        }),
      );
      await writeFile(
        path.join(directory, "index.ts"),
        'export function execute() { return { type: "text", value: "unused" }; }\n',
      );
    },
  });
  try {
    const client = fixture.connect().client;
    const thread = await client.threads.create({
      commandId: crypto.randomUUID(),
      title: "Typed command",
    });
    for (const [args, message] of [
      ["", "Missing required argument 'count'."],
      ["three", "Expected a number, got 'three'."],
      ["3 mode=triple", "Argument 'mode' must be one of: single, spread."],
    ] as const)
      await expect(
        client.inputs.submit({
          ...nativePrompt(thread.id, ""),
          command: { id: "custom:typed-fixture", arguments: args },
        }),
      ).rejects.toMatchObject({ message });
    expect((await client.runs.queue({ threadId: thread.id })).items).toEqual([]);
    expect(fixture.fatalErrors).toEqual([]);
  } finally {
    await fixture.close();
  }
});

test("a custom command submitted as steering queues and executes in its own full turn", async () => {
  const firstStarted = Promise.withResolvers<void>();
  const releaseFirst = Promise.withResolvers<void>();
  const modelPrompts: string[] = [];
  let commandModule: { calls: number } | undefined;
  const fixture = await createNativeIntegrationFixture({
    realBus: true,
    prepare: async ({ dataDir }) => {
      const directory = path.join(dataDir, "cmds", "queued-fixture");
      await mkdir(directory, { recursive: true });
      await writeFile(
        path.join(directory, "def.json"),
        JSON.stringify({
          name: "queued-fixture",
          description: "Queued integration command",
          args: [],
        }),
      );
      const entrypoint = path.join(directory, "index.ts");
      await writeFile(
        entrypoint,
        'export let calls = 0; export function execute() { calls += 1; return { type: "text", value: "Queued command result" }; }\n',
      );
      commandModule = await import(pathToFileURL(entrypoint).href);
    },
    model: new MockLanguageModelV4({
      doStream: async ({ prompt }) => {
        modelPrompts.push(JSON.stringify(prompt));
        if (modelPrompts.length === 1) {
          firstStarted.resolve();
          await releaseFirst.promise;
        }
        return nativeFixtureTextResponse(`Finished full turn ${modelPrompts.length}`);
      },
    }),
  });
  try {
    const client = fixture.connect().client;
    const thread = await client.threads.create({
      commandId: crypto.randomUUID(),
      title: "Queued command",
    });
    const first = await client.inputs.submit(
      nativePrompt(thread.id, "Keep the first turn running"),
    );
    await firstStarted.promise;
    const command = await client.inputs.submit({
      ...nativePrompt(thread.id, "Use the queued command result", "steer"),
      command: { id: "custom:queued-fixture", arguments: "" },
    });
    expect(command.state).toBe("queued");
    expect(commandModule?.calls).toBe(0);
    const queue = await client.runs.queue({ threadId: thread.id });
    expect(queue.items).toHaveLength(1);
    expect(queue.items[0]?.mode).toBe("followup");
    expect(queue.items[0]?.inputId).toBe(command.inputId);
    releaseFirst.resolve();
    await completed(fixture.store, command.inputId);
    const accepted = integrationValue(fixture.store.getInput(command.inputId));
    expect(accepted.mode).toBe("followup");
    expect(accepted.turnId).toBeDefined();
    expect(accepted.turnId).not.toBe(first.turnId);
    expect(commandModule?.calls).toBe(1);
    expect(modelPrompts).toHaveLength(2);
    expect(modelPrompts[0]).not.toContain("Use the queued command result");
    expect(modelPrompts[1]).toContain("Finished full turn 1");
    expect(modelPrompts[1]).toContain("Use the queued command result");
    expect(modelPrompts[1]).toContain("Queued command result");
    expect((await client.runs.queue({ threadId: thread.id })).items).toEqual([]);
    expect(fixture.fatalErrors).toEqual([]);
  } finally {
    releaseFirst.resolve();
    await fixture.close();
  }
});
