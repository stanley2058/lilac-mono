import { describe, expect, it } from "bun:test";

import {
  formatDiscordJobWakeRequestId,
  formatDiscordMessageRequestId,
  formatDiscordSlashRequestId,
  formatGenericRequestId,
  formatQueuedRequestId,
  parseRequestId,
} from "../src/request-ids";

describe("request id protocol", () => {
  it("roundtrips generic request ids", () => {
    const requestId = formatGenericRequestId("abc");
    expect(requestId).toBe("req:abc");
    expect(parseRequestId(requestId)).toEqual({ kind: "generic", id: "abc" });
  });

  it("roundtrips queued request ids", () => {
    const inner = formatDiscordMessageRequestId({ channelId: "c1", messageId: "m1" });
    const requestId = formatQueuedRequestId(inner);
    expect(requestId).toBe("queued:discord:c1:m1");
    expect(parseRequestId(requestId)).toEqual({ kind: "queued", requestId: inner });
  });

  it("roundtrips discord message request ids", () => {
    const requestId = formatDiscordMessageRequestId({ channelId: "c1", messageId: "m1" });
    expect(requestId).toBe("discord:c1:m1");
    expect(parseRequestId(requestId)).toEqual({
      kind: "discord_message",
      channelId: "c1",
      messageId: "m1",
    });
  });

  it("roundtrips the wake of a job with and without a message", () => {
    const reply = formatDiscordJobWakeRequestId({ channelId: "c1", messageId: "m1", wakeId: "w1" });
    expect(reply).toBe("discord:c1:m1:wake:w1");
    expect(parseRequestId(reply)).toEqual({
      kind: "discord_message",
      channelId: "c1",
      messageId: "m1",
      wakeId: "w1",
    });

    const unbound = formatDiscordJobWakeRequestId({ channelId: "c1", wakeId: "w1" });
    expect(unbound).toBe("discord:c1:wake:w1");
    expect(parseRequestId(unbound)).toEqual({
      kind: "discord_wake",
      channelId: "c1",
      wakeId: "w1",
    });
  });

  it("roundtrips discord slash request ids", () => {
    const requestId = formatDiscordSlashRequestId({ channelId: "c1", interactionId: "i1" });
    expect(requestId).toBe("discord:c1:slash:i1");
    expect(parseRequestId(requestId)).toEqual({
      kind: "discord_slash",
      channelId: "c1",
      interactionId: "i1",
    });
  });

  it("parses workflow request ids", () => {
    expect(parseRequestId("wf:wf:with:colon:12")).toEqual({
      kind: "workflow",
      workflowId: "wf:with:colon",
      sequence: 12,
    });
  });
});
