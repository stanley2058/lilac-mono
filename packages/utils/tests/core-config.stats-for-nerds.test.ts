import { describe, expect, it } from "bun:test";

import { coreConfigInputSchemaV1 } from "../core-config/v1";

describe("coreConfigInputSchemaV1 agent.statsForNerds", () => {
  it("defaults to false", () => {
    const parsed = coreConfigInputSchemaV1.parse({});
    expect(parsed.agent.statsForNerds).toBe(false);
  });
});
