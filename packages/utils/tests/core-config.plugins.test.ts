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

  it("accepts disabled ids and opaque per-plugin config", () => {
    const parsed = coreConfigInputSchemaV1.parse({
      plugins: {
        disabled: ["surface", "workflow"],
        config: {
          demo: {
            enabled: true,
            threshold: 2,
          },
        },
      },
    });

    expect(parsed.plugins.disabled).toEqual(["surface", "workflow"]);
    expect(parsed.plugins.config).toEqual({
      demo: {
        enabled: true,
        threshold: 2,
      },
    });
  });
});
