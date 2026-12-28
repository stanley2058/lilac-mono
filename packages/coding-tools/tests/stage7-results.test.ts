import { describe, expect, it } from "bun:test";

import { parsePatch } from "../src/apply-patch";
import { decodePreviouslyLoadedInstructionPaths } from "../src/instructions";

describe("Stage 7 Result boundaries", () => {
  it("returns owned errors for invalid patch input", async () => {
    const patch = await parsePatch("not a patch");
    expect(patch.status).toBe("error");
    if (patch.status === "error") expect(patch.error._tag).toBe("ApplyPatchOperationError");
  });

  it("decodes only supported instruction history shapes", () => {
    const paths = decodePreviouslyLoadedInstructionPaths([
      {
        role: "tool",
        content: [
          {
            type: "tool-result",
            toolName: "read",
            output: {
              type: "json",
              value: {
                loadedInstructions: ["/workspace/AGENTS.md"],
                instructionsText: "Instructions from: /workspace/src/AGENTS.md\nRules",
              },
            },
          },
          {
            type: "tool-result",
            toolName: "read_file",
            output: {
              type: "json",
              value: { loadedInstructions: ["/workspace/legacy/AGENTS.md"] },
            },
          },
        ],
      },
      { role: "tool", content: [{ type: "tool-result", toolName: "bash", output: null }] },
    ]);

    expect([...paths]).toEqual([
      "/workspace/AGENTS.md",
      "/workspace/src/AGENTS.md",
      "/workspace/legacy/AGENTS.md",
    ]);
  });
});
