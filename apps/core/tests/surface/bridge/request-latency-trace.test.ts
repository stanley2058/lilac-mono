import { describe, expect, it } from "bun:test";

import {
  beginDiscordMessageLatencyTrace,
  finishDiscordMessageLatencyTrace,
  recordRequestLatencyStage,
} from "../../../src/surface/bridge/request-latency-trace";

describe("Discord request latency trace", () => {
  it("keeps the first observation when a bus delivery is retried", () => {
    const requestId = "discord:channel-2:message-2";
    beginDiscordMessageLatencyTrace({
      requestId,
      sessionId: "channel-2",
      messageId: "message-2",
      receivedAt: 2_000,
    });
    recordRequestLatencyStage(requestId, "adapterEventPublishedAt", 2_010);
    recordRequestLatencyStage(requestId, "adapterEventPublishedAt", 9_000);
    recordRequestLatencyStage(requestId, "routerReceivedAt", 2_030);
    recordRequestLatencyStage(requestId, "requestPublishedAt", 2_070);
    recordRequestLatencyStage(requestId, "runnerReceivedAt", 2_100);
    recordRequestLatencyStage(requestId, "replyPublishedAt", 2_600);
    recordRequestLatencyStage(requestId, "relayReceivedAt", 2_650);
    recordRequestLatencyStage(requestId, "typingRequestedAt", 2_710);

    expect(finishDiscordMessageLatencyTrace(requestId, 2_830)).toEqual({
      requestId,
      sessionId: "channel-2",
      messageId: "message-2",
      totalMs: 830,
      discordIngressMs: 10,
      adapterEventBusMs: 20,
      routerCompositionMs: 40,
      requestBusMs: 30,
      runnerAdmissionAndQueueMs: 500,
      replyBusMs: 50,
      relaySetupMs: 60,
      discordTypingApiMs: 120,
    });
  });

  it("drops an incomplete trace when typing is confirmed", () => {
    const requestId = "discord:channel-3:message-3";
    beginDiscordMessageLatencyTrace({
      requestId,
      sessionId: "channel-3",
      messageId: "message-3",
      receivedAt: 3_000,
    });

    expect(finishDiscordMessageLatencyTrace(requestId, 3_100)).toBeNull();
    expect(finishDiscordMessageLatencyTrace(requestId, 3_200)).toBeNull();
  });
});
