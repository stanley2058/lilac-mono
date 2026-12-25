import { describe, expect, it } from "bun:test";

import { coreConfigInputSchemaV1 } from "../core-config/v1";

describe("coreConfigInputSchemaV1 agent.statsForNerds", () => {
  it("defaults to false", () => {
    const parsed = coreConfigInputSchemaV1.parse({});
    expect(parsed.agent.statsForNerds).toBe(false);
  });

  it("accepts boolean true", () => {
    const parsed = coreConfigInputSchemaV1.parse({
      agent: {
        statsForNerds: true,
      },
    });

    expect(parsed.agent.statsForNerds).toBe(true);
  });

  it("accepts object mode with verbose flag", () => {
    const parsed = coreConfigInputSchemaV1.parse({
      agent: {
        statsForNerds: { verbose: true },
      },
    });

    expect(parsed.agent.statsForNerds).toEqual({ verbose: true });
  });
});
