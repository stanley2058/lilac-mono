import { describe, expect, it } from "bun:test";

import { parseCoreConfigResult } from "../core-config";
import { CoreConfigV2Invalid } from "../core-config/v2";
import { CoreConfigV3Invalid } from "../core-config/v3";

const s3 = {
  kind: "s3",
  bucket: "bucket",
  prefix: "blobs",
  region: "us-east-1",
  accessKeyIdEnv: "KEY_ID",
  secretAccessKeyEnv: "SECRET",
};

const cases: ReadonlyArray<{ raw: object; path: string; message: string }> = [
  {
    raw: { tools: { output: { artifactTtl: "5 days" } } },
    path: "tools.output.artifactTtl",
    message: "Invalid duration: 5 days",
  },
  {
    raw: { tools: { output: { maxPreviewBytes: "1wat" } } },
    path: "tools.output.maxPreviewBytes",
    message: "Unsupported byte size unit: wat",
  },
  {
    raw: { agent: { transcriptRetention: { maxAge: "1min" } } },
    path: "agent.transcriptRetention.maxAge",
    message: "Unsupported duration unit: min",
  },
  {
    raw: { agent: { transcriptRetention: { maxAge: 0 } } },
    path: "agent.transcriptRetention.maxAge",
    message: "Too small: expected number to be >0",
  },
  {
    raw: { surface: { native: { publicUrl: "nope" } } },
    path: "surface.native.publicUrl",
    message: "Invalid URL",
  },
  {
    raw: { surface: { native: { allowedOrigins: ["foo"] } } },
    path: "surface.native.allowedOrigins.0",
    message: "Invalid URL",
  },
  {
    raw: { blobStorage: { ...s3, endpoint: "nope" } },
    path: "blobStorage.endpoint",
    message: "Invalid URL",
  },
];

describe("invalid config values", () => {
  it.each([2, 3])("reports the field and the reason in version %d", (configVersion) => {
    for (const { raw, path, message } of cases) {
      const parsed = parseCoreConfigResult({ configVersion, ...raw });
      const issues = parsed.match({
        ok: () => [],
        err: (error) =>
          CoreConfigV2Invalid.is(error) || CoreConfigV3Invalid.is(error) ? error.cause.issues : [],
      });
      expect(issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`)).toEqual([
        `${path}: ${message}`,
      ]);
    }
  });
});
