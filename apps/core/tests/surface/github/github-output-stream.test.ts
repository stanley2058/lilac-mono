import { describe, expect, it } from "bun:test";
import { Result } from "better-result";

import {
  SurfacePermissionDenied,
  SurfaceUnavailable,
  type SurfaceOutputPart,
  type SurfaceOutputPartDisposition,
} from "../../../src/surface/adapter";
import { GithubOutputStream } from "../../../src/surface/github/output/github-output-stream";
import { instantClock } from "../../shared/instant-clock";

type StreamApi = ConstructorParameters<typeof GithubOutputStream>[1];

function createApi(comments: string[], overrides: Partial<StreamApi> = {}): StreamApi {
  return {
    createComment: async (body) => {
      comments.push(body);
      return Result.ok({ id: 1 });
    },
    listCommentsSince: async () => Result.ok([]),
    resolveWebBaseUrl: async () => "https://github.com",
    ...overrides,
  };
}

describe("GithubOutputStream", () => {
  it("distinguishes visible, terminal-only, and ignored presentation parts", async () => {
    const stream = new GithubOutputStream(
      { platform: "github", channelId: "octo/repo#1" },
      createApi([]),
    );
    const optionalParts = [
      { type: "text.delta", delta: "Visible text" },
      {
        type: "reasoning.status",
        update: { startedAtMs: 1, frozenAtMs: 2, detailText: "thinking" },
      },
      {
        type: "tool.status",
        update: { toolCallId: "tool", display: "bash pwd", status: "start" },
      },
      { type: "meta.stats", line: "stats" },
      {
        type: "attachment.add",
        attachment: {
          kind: "file",
          mimeType: "text/plain",
          filename: "result.txt",
          bytes: new Uint8Array([1]),
        },
      },
    ] satisfies readonly SurfaceOutputPart[];

    const dispositions: SurfaceOutputPartDisposition[] = [];
    for (const part of optionalParts) {
      const result = await stream.push(part);
      if (result.status === "error") throw result.error;
      dispositions.push(result.value);
    }
    expect(dispositions).toEqual(["visible", "ignored", "terminal", "ignored", "terminal"]);
    await expect(stream.abort("test")).resolves.toEqual(Result.ok(undefined));
  });

  it("does not resolve the web host without a reply target", async () => {
    const comments: string[] = [];
    const stream = new GithubOutputStream(
      { platform: "github", channelId: "octo/repo#47" },
      createApi(comments, {
        resolveWebBaseUrl: async () => {
          throw new Error("no reply target, the host must not be resolved");
        },
      }),
    );
    await stream.push({ type: "text.set", text: "plain" });

    const finished = await stream.finish();

    expect(finished.status).toBe("ok");
    expect(comments[0]).not.toContain("In reply to");
  });
});

it("splits large final output within GitHub's comment limit", async () => {
  const comments: string[] = [];
  const stream = new GithubOutputStream(
    { platform: "github", channelId: "owner/repo#1" },
    createApi(comments),
  );
  await stream.push({ type: "text.set", text: "x".repeat(140_000) });
  const result = await stream.finish();
  expect(result.isOk()).toBe(true);
  expect(comments).toHaveLength(3);
  expect(comments.every((comment) => comment.length <= 65_536)).toBe(true);
});

it("splits at a line end and keeps a code block a code block", async () => {
  const comments: string[] = [];
  const stream = new GithubOutputStream(
    { platform: "github", channelId: "owner/repo#1" },
    createApi(comments),
  );
  const lines = Array.from({ length: 5_000 }, (_, index) => `line ${index} of the program`);
  await stream.push({
    type: "text.set",
    text: ["Here it is:", "~~~ts", ...lines, "~~~", "Done."].join("\n"),
  });

  await stream.finish();

  expect(comments).toHaveLength(2);
  expect(comments.every((comment) => comment.length <= 65_536)).toBe(true);
  const [first, second] = comments.map((comment) => comment.split("\n"));
  expect(first?.at(-1)).toBe("~~~");
  expect(second?.slice(0, 2)).toEqual([expect.stringContaining("<!--"), "~~~ts"]);
  const posted = [...first!, ...second!].filter((line) => line.startsWith("line "));
  expect(posted).toEqual(lines);
});

it("splits a long line between two words", async () => {
  const comments: string[] = [];
  const stream = new GithubOutputStream(
    { platform: "github", channelId: "owner/repo#1" },
    createApi(comments),
  );
  await stream.push({ type: "text.set", text: "sentence ".repeat(10_000) });

  await stream.finish();

  const words = comments.flatMap((comment) => comment.split("\n")[1]!.trim().split(" "));
  expect(words).toHaveLength(10_000);
  expect(new Set(words)).toEqual(new Set(["sentence"]));
});

describe("a comment that GitHub does not confirm", () => {
  const failures = {
    unavailable: new SurfaceUnavailable({
      platform: "github",
      operation: "finish-output",
      message: "no response",
    }),
    denied: new SurfacePermissionDenied({
      platform: "github",
      operation: "finish-output",
      message: "locked",
    }),
  };

  /** Fails the second create call, after GitHub has stored the comment or before. */
  async function postThreeParts(input: {
    readonly failure: keyof typeof failures;
    readonly stored: boolean;
  }) {
    const comments: Array<{ id: number; body: string }> = [];
    const clock = instantClock();
    let calls = 0;
    const stream = new GithubOutputStream(
      { platform: "github", channelId: "owner/repo#1" },
      createApi([], {
        createComment: async (body) => {
          calls += 1;
          const failed = calls === 2;
          const comment = { id: 100 + calls, body };
          if (!failed || input.stored) comments.push(comment);
          return failed ? Result.err(failures[input.failure]) : Result.ok({ id: comment.id });
        },
        listCommentsSince: async () =>
          Result.ok(comments.map(({ id, body }) => ({ id, body: `${body}\r\n` }))),
      }),
      { retryClock: clock },
    );
    await stream.push({ type: "text.set", text: "x".repeat(140_000) });
    return { result: await stream.finish(), comments, clock };
  }

  it.each([true, false])("is posted exactly once when stored is %p", async (stored) => {
    const { result, comments, clock } = await postThreeParts({ failure: "unavailable", stored });

    if (result.isErr()) throw result.error;
    expect(result.value.created.map((ref) => ref.messageId)).toEqual(
      comments.map((comment) => String(comment.id)),
    );
    expect(comments).toHaveLength(3);
    expect(clock.waits).toEqual([1_000]);
  });

  it("is not repeated when GitHub refuses it", async () => {
    const { result, comments, clock } = await postThreeParts({ failure: "denied", stored: false });

    expect(result.isErr()).toBe(true);
    expect(comments).toHaveLength(1);
    expect(clock.waits).toEqual([]);
  });
});
