import { expect, test } from "bun:test";
import { coreRequestDeliveryCodecs } from "../src/core-integration";

const requestDeliveryId = "00000000-0000-4000-8000-000000000001";
const work = {
  requestDeliveryId,
  requestId: "request",
  sessionId: "session",
  requestClient: "discord" as const,
  headers: { request_id: "request", session_id: "session", request_client: "discord" },
  data: { requestDeliveryId, queue: "prompt" as const, messages: [] },
};

for (const safetyMode of ["trusted", "restricted", undefined] as const) {
  test(`accepted work round-trips ${safetyMode ?? "legacy missing"} safety mode`, () => {
    const value = { ...work, ...(safetyMode ? { safetyMode } : {}) };
    const codec = coreRequestDeliveryCodecs.acceptedWork;
    const serialized = codec.serialize!(value).unwrap();
    expect(codec.deserialize!(serialized).unwrap()).toEqual(value);
  });
}

test("accepted work rejects an unrecognized safety mode", () => {
  expect(
    coreRequestDeliveryCodecs.acceptedWork.decode({ ...work, safetyMode: "full" }).isErr(),
  ).toBe(true);
});
