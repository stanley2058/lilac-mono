import { describe, expect, it } from "bun:test";

import { coreConfigInputSchemaV1 } from "../core-config/v1";

describe("coreConfigInputSchemaV1 plugins", () => {
  it("defaults plugins.disabled and plugins.config", () => {
    const parsed = coreConfigInputSchemaV1.parse({});

    expect(parsed.plugins).toEqual({
      disabled: [],
      config: {},
    });
  });
});
