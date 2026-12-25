import { describe, expect, it } from "bun:test";

import { coreConfigInputSchemaV1 } from "../core-config/v1";

describe("coreConfigInputSchemaV1 agent.reasoningDisplay", () => {
  it("accepts detailed mode", () => {
    const parsed = coreConfigInputSchemaV1.parse({
      agent: {
        reasoningDisplay: "detailed",
      },
    });

    expect(parsed.agent.reasoningDisplay).toBe("detailed");
  });

  it("accepts none mode", () => {
    const parsed = coreConfigInputSchemaV1.parse({
      agent: {
        reasoningDisplay: "none",
      },
    });

    expect(parsed.agent.reasoningDisplay).toBe("none");
  });
});
