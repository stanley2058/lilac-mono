import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { getTestBlobStore } from "../../blob-storage/tests/helpers/blob-store";
import { createToolResultArtifactStore } from "../src/core-artifact-store";
import { createToolResultOutputNormalizer } from "../src/core-output-normalizer";

describe("Core read output normalization", () => {
  let root: string;

  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), "lilac-core-read-normalizer-"));
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it("does not create overflow artifacts for direct or settled trusted reads", async () => {
    const artifacts = createToolResultArtifactStore(
      path.join(root, "tool-results"),
      await getTestBlobStore(),
    );
    await artifacts.init();
    const create = spyOn(artifacts, "create");
    const normalize = createToolResultOutputNormalizer({
      artifacts,
      owner: { requestId: "request-a", scopeId: "session-a" },
      getOutputConfig: () => ({
        maxPreviewBytes: 10,
        artifactTtlMs: 60_000,
        artifactMaxBytesPerSession: 1024 * 1024,
      }),
    });
    const readOutput = {
      type: "json" as const,
      value: {
        success: true,
        content: "x".repeat(100),
        nextStart: { type: "offset", offset: 100 },
      },
    };
    const trustedContext = {
      toolCallId: "read-a",
      toolName: "read",
      bypassGenericOutputNormalizer: true,
      aggregateOutputBudgetExempt: true,
    };

    expect(await normalize(readOutput, trustedContext)).toEqual(readOutput);
    expect(
      await normalize.normalizeSettled([
        { output: readOutput, context: trustedContext },
        {
          output: readOutput,
          context: { ...trustedContext, toolCallId: "read-b" },
        },
      ]),
    ).toEqual([readOutput, readOutput]);
    expect(create).not.toHaveBeenCalled();
  });

  it("redacts plugin text without losing the line after an empty header", async () => {
    const normalize = createToolResultOutputNormalizer({
      owner: { requestId: "request-a", scopeId: "session-a" },
      getOutputConfig: () => ({
        maxPreviewBytes: 1024 * 1024,
        artifactTtlMs: 60_000,
        artifactMaxBytesPerSession: 1024 * 1024,
      }),
    });
    const blankLines = "\n".repeat(200_000);

    expect(
      await normalize(
        {
          type: "text",
          value: `${blankLines}start\nauthorization:\nstatus: ready\n\u001b[1mAPI_KEY=plugin-value\u001b[0m\u0000`,
        },
        { toolCallId: "plugin", toolName: "plugin" },
      ),
    ).toEqual({
      type: "text",
      value: `${blankLines}start\nauthorization:\nstatus: ready\nAPI_KEY=<redacted>`,
    });
  });
});
