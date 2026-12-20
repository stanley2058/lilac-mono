import { describe, expect, it } from "bun:test";

import { isHeartbeatAckText } from "../../src/heartbeat/common";

describe("isHeartbeatAckText", () => {
  it.each([
    ["HEARTBEAT_OK", true],
    ["  HEARTBEAT_OK  ", true],
    ['"HEARTBEAT_OK"', true],
    ["'HEARTBEAT_OK'", true],
    ["`HEARTBEAT_OK`", true],
    ["HEARTBEAT_OK all good", false],
    ['"HEARTBEAT_OK" all good', false],
    ["<b>HEARTBEAT_OK</b>", false],
  ])("reads %s as an ack: %p", (text, expected) => {
    expect(isHeartbeatAckText(text)).toBe(expected);
  });
});
