import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { Result } from "better-result";

import { BlobAdapterFailure } from "../../blob-storage/src";
import { getTestBlobStore } from "../../blob-storage/tests/helpers/blob-store";
import {
  createToolResultArtifactStore,
  legacyToolResultUri,
  TOOL_RESULT_UNAVAILABLE_MESSAGE,
  TOOL_RESULT_UNREADABLE_MESSAGE,
} from "@stanley2058/lilac-tool-results/core-artifact-store";
import { fsTool } from "../src/fs/fs";

describe("read tool-result resources", () => {
  let baseDir: string;

  beforeEach(async () => {
    baseDir = await mkdtemp(path.join(tmpdir(), "lilac-read-artifact-"));
  });

  afterEach(async () => {
    await rm(baseDir, { recursive: true, force: true });
  });

  it("pages artifacts by Unicode character offset independent of cwd", async () => {
    const store = createToolResultArtifactStore(
      path.join(baseDir, "tool-results"),
      await getTestBlobStore(),
    );
    await store.init();
    const created = (
      await store.create({
        sessionId: "session-a",
        requestId: "request-a",
        toolCallId: "call-a",
        toolName: "bash",
        content: "ab😀cd",
        ttlMs: 60_000,
        maxBytesPerSession: 1024,
      })
    ).unwrap();
    expect(created.uri).toMatch(/^resource:\/\/t1_[0-9a-f]{32}$/u);
    const readFile = fsTool(baseDir, {
      toolResultArtifacts: store,
      requestContext: { requestId: "request-a", sessionId: "session-a" },
    }).read;

    const output = await readFile.execute!(
      {
        path: created.uri,
        cwd: "ssh-host:/ignored",
        start: { type: "offset", offset: 2 },
        maxCharacters: 2,
      },
      { toolCallId: "read-a", messages: [], context: {} },
    );
    expect(output).toEqual({
      success: true,
      kind: "artifact",
      resolvedPath: created.uri,
      content: "😀c",
      startOffset: 2,
      endOffset: 4,
      totalCharacters: 5,
      nextStart: { type: "offset", offset: 4 },
      hasMore: true,
    });

    const next = await readFile.execute!(
      { path: created.uri, start: { type: "offset", offset: 4 }, maxCharacters: 10 },
      { toolCallId: "read-next", messages: [], context: {} },
    );
    expect(next).toMatchObject({ content: "d", startOffset: 4, endOffset: 5, hasMore: false });

    const legacy = await readFile.execute!(
      { path: legacyToolResultUri(created.uri) },
      { toolCallId: "read-legacy", messages: [], context: {} },
    );
    expect(legacy).toMatchObject({ success: true, content: "ab😀cd" });
  });

  it("supports line starts for artifacts and offset starts for ordinary files", async () => {
    const store = createToolResultArtifactStore(
      path.join(baseDir, "tool-results"),
      await getTestBlobStore(),
    );
    await store.init();
    const created = (
      await store.create({
        sessionId: "session-a",
        requestId: "request-a",
        toolCallId: "call-a",
        toolName: "bash",
        content: "first\nab😀cd",
        ttlMs: 60_000,
        maxBytesPerSession: 1024,
      })
    ).unwrap();
    const readFile = fsTool(baseDir, {
      toolResultArtifacts: store,
      requestContext: { requestId: "request-a", sessionId: "session-a" },
    }).read;

    await writeFile(path.join(baseDir, "ordinary.txt"), "ab😀\ncd");

    const artifactWithLine = await readFile.execute!(
      {
        path: created.uri,
        start: { type: "line", line: 2, column: 2 },
        maxCharacters: 2,
      },
      { toolCallId: "artifact-line", messages: [], context: {} },
    );
    const fileWithOffset = await readFile.execute!(
      {
        path: "ordinary.txt",
        start: { type: "offset", offset: 2 },
        maxCharacters: 2,
      },
      { toolCallId: "file-offset", messages: [], context: {} },
    );

    expect(artifactWithLine).toMatchObject({
      success: true,
      content: "😀c",
      nextStart: { type: "line", line: 2, column: 4 },
    });
    expect(fileWithOffset).toMatchObject({
      success: true,
      content: "😀\n",
      nextStart: { type: "offset", offset: 4 },
    });
  });

  it("allows artifact reads but rejects filesystem paths in artifact-only mode", async () => {
    const store = createToolResultArtifactStore(
      path.join(baseDir, "tool-results"),
      await getTestBlobStore(),
    );
    await store.init();
    const created = (
      await store.create({
        sessionId: "session-a",
        requestId: "request-a",
        toolCallId: "call-a",
        toolName: "bash",
        content: "restricted artifact",
        ttlMs: 60_000,
        maxBytesPerSession: 1024,
      })
    ).unwrap();
    const readFile = fsTool(baseDir, {
      artifactOnly: true,
      toolResultArtifacts: store,
      requestContext: { requestId: "request-a", sessionId: "session-a" },
    }).read;

    const artifact = await readFile.execute!(
      { path: created.uri },
      { toolCallId: "read-artifact", messages: [], context: {} },
    );
    const ordinary = await readFile.execute!(
      { path: path.join(baseDir, "ordinary.txt") },
      { toolCallId: "read-ordinary", messages: [], context: {} },
    );

    expect(artifact).toMatchObject({ success: true, content: "restricted artifact" });
    expect(ordinary).toMatchObject({
      success: false,
      error: {
        code: "PERMISSION",
        message: "Restricted sessions can use read only with resource:// references.",
      },
    });
  });

  it("does not reveal foreign or missing artifact existence", async () => {
    const store = createToolResultArtifactStore(
      path.join(baseDir, "tool-results"),
      await getTestBlobStore(),
    );
    await store.init();
    const created = (
      await store.create({
        sessionId: "session-a",
        requestId: "request-a",
        toolCallId: "call-a",
        toolName: "bash",
        content: "secret",
        ttlMs: 60_000,
        maxBytesPerSession: 1024,
      })
    ).unwrap();
    const readFile = fsTool(baseDir, {
      toolResultArtifacts: store,
      requestContext: { requestId: "request-b", sessionId: "session-b" },
    }).read;

    const foreign = await readFile.execute!(
      { path: created.uri },
      { toolCallId: "read-b", messages: [], context: {} },
    );
    const missing = await readFile.execute!(
      { path: "tool-result://00000000-0000-0000-0000-000000000000" },
      { toolCallId: "read-c", messages: [], context: {} },
    );
    const expected = {
      success: false,
      error: { code: "UNKNOWN", message: TOOL_RESULT_UNAVAILABLE_MESSAGE },
    };
    expect(foreign).toMatchObject(expected);
    expect(missing).toMatchObject(expected);
  });

  it("reports evicted artifacts as unavailable", async () => {
    const store = createToolResultArtifactStore(
      path.join(baseDir, "tool-results"),
      await getTestBlobStore(),
    );
    await store.init();
    const first = (
      await store.create({
        sessionId: "session-a",
        requestId: "request-a",
        toolCallId: "call-a",
        toolName: "bash",
        content: "123456",
        ttlMs: 60_000,
        maxBytesPerSession: 8,
      })
    ).unwrap();
    await store.create({
      sessionId: "session-a",
      requestId: "request-a",
      toolCallId: "call-b",
      toolName: "bash",
      content: "abcdef",
      ttlMs: 60_000,
      maxBytesPerSession: 8,
    });
    const readFile = fsTool(baseDir, {
      toolResultArtifacts: store,
      requestContext: { requestId: "request-a", sessionId: "session-a" },
    }).read;
    const output = await readFile.execute!(
      { path: first.uri },
      { toolCallId: "read-evicted", messages: [], context: {} },
    );
    expect(output).toMatchObject({
      success: false,
      error: { message: TOOL_RESULT_UNAVAILABLE_MESSAGE },
    });
  });

  it("does not say that an artifact is gone when its storage only fails", async () => {
    const blobs = await getTestBlobStore();
    const store = createToolResultArtifactStore(path.join(baseDir, "tool-results"), blobs);
    await store.init();
    const created = (
      await store.create({
        sessionId: "session-a",
        requestId: "request-a",
        toolCallId: "call-a",
        toolName: "bash",
        content: "needle",
        ttlMs: 60_000,
        maxBytesPerSession: 1024,
      })
    ).unwrap();
    const tools = fsTool(baseDir, {
      toolResultArtifacts: store,
      requestContext: { requestId: "request-a", sessionId: "session-a" },
    });
    const open = spyOn(blobs, "open").mockImplementation(async () =>
      Result.err(
        new BlobAdapterFailure({ kind: "timeout", operation: "open", message: "storage is away" }),
      ),
    );
    try {
      const read = await tools.read.execute!(
        { path: created.uri },
        { toolCallId: "read", messages: [], context: {} },
      );
      const grep = await tools.grep.execute!(
        { pattern: "needle", path: created.uri },
        { toolCallId: "grep", messages: [], context: {} },
      );
      expect(read).toMatchObject({ error: { message: TOOL_RESULT_UNREADABLE_MESSAGE } });
      expect(grep).toMatchObject({ error: TOOL_RESULT_UNREADABLE_MESSAGE });
    } finally {
      open.mockRestore();
    }
    expect(
      await tools.read.execute!(
        { path: created.uri },
        { toolCallId: "read-again", messages: [], context: {} },
      ),
    ).toMatchObject({ success: true, content: "needle" });
  });

  it("greps artifacts inline without creating another artifact", async () => {
    const store = createToolResultArtifactStore(
      path.join(baseDir, "tool-results"),
      await getTestBlobStore(),
    );
    await store.init();
    const created = (
      await store.create({
        sessionId: "session-a",
        requestId: "request-a",
        toolCallId: "call-a",
        toolName: "bash",
        content: `first\n${"x".repeat(8_000)}:needle\nlast`,
        ttlMs: 60_000,
        maxBytesPerSession: 16 * 1024,
      })
    ).unwrap();
    const create = spyOn(store, "create");
    const tools = fsTool(baseDir, {
      experimentalHashlineEdit: true,
      maxOutputBytes: 512,
      toolResultArtifacts: store,
      requestContext: { requestId: "request-a", sessionId: "session-a" },
    });

    const output = await tools.grep.execute!(
      { pattern: "needle", path: created.uri },
      { toolCallId: "grep-artifact", messages: [], context: {} },
    );
    expect(output).toMatchObject({
      mode: "default",
      truncated: true,
      results: [{ file: created.uri, line: 2 }],
    });
    expect(Buffer.byteLength(JSON.stringify(output, null, 2), "utf8")).toBeLessThanOrEqual(512);
    expect(create).not.toHaveBeenCalled();

    const legacyUri = legacyToolResultUri(created.uri);
    const legacy = await tools.grep.execute!(
      { pattern: "needle", path: legacyUri },
      { toolCallId: "grep-artifact-legacy", messages: [], context: {} },
    );
    expect(legacy).toMatchObject({
      mode: "default",
      results: [{ file: legacyUri, line: 2 }],
    });

    const hashline = await tools.grep.execute!(
      { pattern: "needle", path: created.uri, mode: "hashline" },
      { toolCallId: "grep-artifact-hashline", messages: [], context: {} },
    );
    expect(hashline).toMatchObject({
      mode: "hashline",
      error: expect.stringContaining("unavailable for transient resources"),
    });

    const foreignTools = fsTool(baseDir, {
      experimentalHashlineEdit: true,
      toolResultArtifacts: store,
      requestContext: { requestId: "request-b", sessionId: "session-b" },
    });
    const foreignHashline = await foreignTools.grep.execute!(
      { pattern: "needle", path: created.uri, mode: "hashline" },
      { toolCallId: "grep-artifact-foreign", messages: [], context: {} },
    );
    expect(foreignHashline).toMatchObject({ error: TOOL_RESULT_UNAVAILABLE_MESSAGE });
    expect(create).not.toHaveBeenCalled();
  });
});
