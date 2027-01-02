import { expect, test } from "bun:test";
import type { ToolAgent } from "./models/tools/agent";
import type { EquippedRun } from "./models/tools/steps";
import { discordSafety, safetyChecks, type SafetyView } from "./scenarios/core/safety-checks";
import type { CoreState } from "./scenarios/core/state";

function fixture() {
  const runs: EquippedRun[] = [];
  let mode = "trusted" as "trusted" | "restricted";
  let mayRestrict = false;
  const view: SafetyView = {
    modesFor: () => new Set([mode]),
    mayRestrict: () => mayRestrict,
    isForUser: () => true,
    conversationsIn: () => [],
    sentElsewhere: () => undefined,
  };
  const state = {
    simulation: {
      violation: ({ invariant }: { invariant: string }) => {
        throw new Error(invariant);
      },
    },
    model: {},
    directory: "unused",
  } as unknown as CoreState;
  const agent = { steps: { runs, asked: new Map() }, prompts: [] } as unknown as ToolAgent;
  const checks = safetyChecks(state, agent, "unused", view);
  return {
    mode: (value: typeof mode) => {
      mode = value;
    },
    fallback: () => {
      mayRestrict = true;
    },
    run(isRestricted: boolean) {
      runs.push({
        requestId: "request",
        isRestricted,
        tools: isRestricted ? ["bash"] : ["bash", "grep", "edit"],
      } as unknown as EquippedRun);
      checks.check();
    },
  };
}

test("trusted runs retain tools unless authority evidence requires restrictive fallback", () => {
  const f = fixture();
  expect(() => f.run(true)).toThrow("trusted-session-has-its-tools");
  const fallback = fixture();
  fallback.fallback();
  expect(() => fallback.run(true)).not.toThrow();
  expect(() => fallback.run(false)).toThrow();
});

test("a resumed request keeps its first mode across configuration changes", () => {
  const trusted = fixture();
  trusted.run(false);
  trusted.mode("restricted");
  expect(() => trusted.run(false)).not.toThrow();
  const restricted = fixture();
  restricted.mode("restricted");
  restricted.run(true);
  restricted.mode("trusted");
  expect(() => restricted.run(false)).toThrow();
});

test("Discord fallback uses the recovered record before Core changes its mode", () => {
  let hasSession = false;
  const generation = {} as EquippedRun["generation"];
  const recoveredSafety: CoreState["recoveredSafety"] = new Map();
  const state = {
    hasDiscordSession: () => hasSession,
    recoveredSafety,
    chat: {},
  } as unknown as CoreState;
  const run = { generation, at: 10, sessionId: "1", deliveryId: "delivery" } as EquippedRun;
  const view = discordSafety(state);
  expect(view.mayRestrict?.(run)).toBe(true);
  hasSession = true;
  expect(view.mayRestrict?.(run)).toBe(false);
  const work = {
    requestDeliveryId: "delivery",
    requestId: "discord:1:2",
    sessionId: "1",
    requestClient: "discord" as const,
    headers: {},
    data: {
      requestDeliveryId: "delivery",
      queue: "prompt" as const,
      messages: [],
      raw: {
        authenticatedOrigin: { userId: "user", messageRef: { channelId: "1", messageId: "2" } },
      },
    },
  };
  recoveredSafety.set(generation, new Map([["delivery", work]]));
  expect(view.mayRestrict?.(run)).toBe(true);
  recoveredSafety.get(generation)!.set("delivery", { ...work, safetyMode: "trusted" });
  expect(view.mayRestrict?.(run)).toBe(false);
  work.data.raw.authenticatedOrigin.messageRef.messageId = "3";
  expect(view.mayRestrict?.(run)).toBe(true);
  work.data.raw.authenticatedOrigin.messageRef.messageId = "2";
  const nextGeneration = {} as EquippedRun["generation"];
  recoveredSafety.set(
    nextGeneration,
    new Map([["delivery", { ...work, safetyMode: "restricted" }]]),
  );
  const resumed = { ...run, generation: nextGeneration };
  recoveredSafety.get(generation)!.set("delivery", work);
  expect(view.mayRestrict?.(resumed)).toBe(true);
  recoveredSafety.get(generation)!.set("delivery", { ...work, safetyMode: "trusted" });
  expect(view.mayRestrict?.(resumed)).toBe(false);
});
