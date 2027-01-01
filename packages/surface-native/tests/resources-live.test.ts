import { nativeSessionId } from "@stanley2058/lilac-surface-contracts/native/native-protocol";
import { resolveRestrictedSessionTmpDir } from "@stanley2058/lilac-fs/attachment-utils";
import { afterEach, expect, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtemp, mkdir, open, readFile, symlink, writeFile, rm } from "node:fs/promises";
import { join, relative as relativePath } from "node:path";
import { tmpdir, homedir } from "node:os";
import { FileSystem } from "@stanley2058/lilac-fs";
import { Result } from "better-result";
import { nativeFailure } from "@stanley2058/lilac-native-store/errors";
import { NativeStore } from "@stanley2058/lilac-native-store/store";
import { NativeLiveFileService, rewriteNativePublishedFileLinks } from "../src/resources-live";

const directories: string[] = [];
const stores: NativeStore[] = [];
afterEach(async () => {
  for (const store of stores.splice(0)) store.close();
  await Promise.all(
    directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

/** Serves a temporary root to the full-access owner of one thread. */
async function liveFixture(
  options: {
    participants?: Record<string, "full" | "restricted">;
    denyPaths?: readonly string[];
  } = {},
) {
  const root = await mkdtemp(join(tmpdir(), "lilac-native-files-"));
  directories.push(root);
  const native = new NativeStore(new Database(":memory:"));
  stores.push(native);
  native.initialize().unwrap();
  for (const [id, toolMode] of Object.entries({ owner: "full" as const, ...options.participants }))
    native
      .upsertUser({
        id,
        providerId: id,
        role: id === "owner" ? "owner" : "participant",
        toolMode,
        displayName: id,
      })
      .unwrap();
  const thread = native.createThread("owner", { commandId: "thread" }).unwrap();
  const service = new NativeLiveFileService({
    native,
    filesystem: new FileSystem(root, {
      denyPaths: (options.denyPaths ?? []).map((path) => join(root, path)),
    }),
    toolRoot: root,
    remoteDenyPaths: [],
  });
  return { root, native, thread, service };
}

test("a reply too costly to parse keeps its links as written", () => {
  const text = `${">".repeat(32_000)}[Notes](/tmp/notes.txt)`;
  const rewritten = rewriteNativePublishedFileLinks({
    text,
    threadId: "thread",
    actorId: "owner",
    cwd: "/tmp",
    register: () => {
      throw new Error("No path should be published");
    },
  });
  expect(rewritten.unwrap()).toBe(text);
});

test("conversation reference links stay as written", () => {
  const text =
    "[Earlier](/?ref=native:3f766693-90b0-4523-ac9f-1dca53e016f0&message=1c9d026d-6457-4e51-8e12-5ae56f9e9141)";
  const rewritten = rewriteNativePublishedFileLinks({
    text,
    threadId: "thread",
    actorId: "owner",
    cwd: "/tmp",
    register: () => {
      throw new Error("No path should be published");
    },
  });
  expect(rewritten.unwrap()).toBe(text);
  const path = "/tmp/..?ref=native:notes.txt";
  const published = rewriteNativePublishedFileLinks({
    text: `[Notes](${path})`,
    threadId: "thread",
    actorId: "owner",
    cwd: "/tmp",
    register: (_actorId, threadId, registered) =>
      Result.ok({ id: "notes", threadId, path: registered }),
  });
  expect(published.unwrap()).toBe("[Notes](/api/files/notes)");
});

test("published paths read latest bytes, reject unpublished IDs, and honor filesystem deny paths", async () => {
  const { root, native, thread, service } = await liveFixture({
    participants: { outsider: "full" },
    denyPaths: ["private.txt"],
  });
  const file = join(root, "notes.txt");
  await writeFile(file, "before");
  const reference = native.registerPublishedPath("owner", thread.id, file, root).unwrap();
  expect(new TextDecoder().decode((await service.read("owner", reference.id)).unwrap().bytes)).toBe(
    "before",
  );
  await writeFile(file, "after");
  expect(new TextDecoder().decode((await service.read("owner", reference.id)).unwrap().bytes)).toBe(
    "after",
  );
  expect((await service.read("outsider", reference.id)).status).toBe("error");
  expect((await service.read("owner", file)).status).toBe("error");
  await writeFile(join(root, "private.txt"), "private");
  const denied = native
    .registerPublishedPath("owner", thread.id, join(root, "private.txt"), root)
    .unwrap();
  expect((await service.read("owner", denied.id)).status).toBe("error");
  await rm(file);
  expect((await service.read("owner", reference.id)).status).toBe("error");
});

test("a published file answers 503 while its record cannot be read, and 404 when it is gone", async () => {
  const { root, native, thread, service } = await liveFixture();
  const file = join(root, "notes.txt");
  await writeFile(file, "text");
  const { id } = native.registerPublishedPath("owner", thread.id, file, root).unwrap();
  const get = async () =>
    (await service.handle(new Request(`http://native/api/files/${id}`), "owner"))?.status;
  spyOn(native, "readPublishedPath").mockReturnValueOnce(
    Result.err(nativeFailure("sqlite", "The database is busy")),
  );
  expect(await get()).toBe(503);
  expect(await get()).toBe(200);
  await rm(file);
  expect(await get()).toBe(404);
});

test("assistant file links publish stable authorized live previews without rewriting web URLs or code", async () => {
  const { root, native, thread, service } = await liveFixture();
  const path = join(root, "notes.txt");
  await writeFile(path, "latest");
  const original = `[Notes](${path}) [Site](https://example.com) \`[Code](/not-a-file)\``;
  const rewrite = () =>
    rewriteNativePublishedFileLinks({
      text: original,
      threadId: thread.id,
      actorId: "owner",
      cwd: root,
      register: (...args) => native.registerPublishedPath(...args),
    }).unwrap();
  const rewritten = rewrite();
  expect(rewrite()).toBe(rewritten);
  expect(rewritten).toContain("[Site](https://example.com)");
  expect(rewritten).toContain("`[Code](/not-a-file)`");
  const fileUrl = /\[Notes\]\(([^)]+)\)/u.exec(rewritten)?.[1];
  expect(fileUrl).toStartWith("/api/files/");
  const response = await service.handle(new Request(`http://local${fileUrl}`), "owner");
  expect(await response?.text()).toBe("latest");
  expect(response?.headers.get("content-disposition")).toStartWith("inline;");
});

test("text preview reads only a bounded prefix of a published file above the download limit", async () => {
  const { root, native, thread, service } = await liveFixture();
  const path = join(root, "large.txt");
  await using file = await open(path, "w");
  await file.write(Buffer.alloc(65_536, 97));
  await file.truncate(1_073_741_824);
  const reference = native.registerPublishedPath("owner", thread.id, path, root).unwrap();
  const response = await service.handle(
    new Request(`http://native/api/files/${reference.id}/preview`),
    "owner",
  );
  expect(response?.status).toBe(200);
  expect(await response?.json()).toEqual({
    text: "a".repeat(65_536),
    byteLength: 1_073_741_824,
    truncated: true,
  });
  expect(
    (await service.handle(new Request(`http://native/api/files/${reference.id}`), "owner"))?.status,
  ).toBe(404);
  await file.write(Buffer.from([0]), 0, 1, 0);
  expect(
    (await service.handle(new Request(`http://native/api/files/${reference.id}/preview`), "owner"))
      ?.status,
  ).toBe(422);
  await rm(path);
  expect(
    (await service.handle(new Request(`http://native/api/files/${reference.id}/preview`), "owner"))
      ?.status,
  ).toBe(404);
});

test("inline path resolution expands paths and enforces thread and filesystem permissions", async () => {
  const { root, native, thread, service } = await liveFixture({
    participants: { reader: "full", outsider: "full", restricted: "restricted" },
    denyPaths: ["private.txt"],
  });
  native.shareThread("owner", { threadId: thread.id, userId: "reader", grant: "read" }).unwrap();
  native
    .shareThread("owner", { threadId: thread.id, userId: "restricted", grant: "edit" })
    .unwrap();
  await writeFile(join(root, "example.md"), "# Example");
  await writeFile(join(root, "private.txt"), "denied");
  const relative = (await service.resolve("owner", thread.id, "./example.md")).unwrap();
  expect(relative.path).toBe(join(root, "example.md"));
  expect(relative.name).toBe("example.md");
  expect(relative.href).toStartWith("/api/files/");
  expect((await service.resolve("owner", thread.id, relative.path)).unwrap()).toEqual(relative);
  const response = await service.handle(
    new Request(`http://native${relative.href}/preview`),
    "reader",
  );
  expect(await response?.json()).toMatchObject({ text: "# Example", truncated: false });
  for (const actor of ["reader", "outsider", "restricted"])
    expect((await service.resolve(actor, thread.id, relative.path)).status).toBe("error");
  for (const path of ["./missing.md", "./private.txt"])
    expect((await service.resolve("owner", thread.id, path)).status).toBe("error");
  const homeRelative = `~/${relativePath(homedir(), join(root, "example.md"))}`;
  expect((await service.resolve("owner", thread.id, homeRelative)).unwrap()).toEqual(relative);
});

test("restricted file resolution uses the thread's virtual tmp directory exactly once", async () => {
  const native = new NativeStore(new Database(":memory:"));
  native.initialize().unwrap();
  native
    .upsertUser({
      id: "limited",
      providerId: "limited",
      role: "participant",
      toolMode: "restricted",
      displayName: "Limited",
    })
    .unwrap();
  const thread = native.createThread("limited", { commandId: "restricted-resolve" }).unwrap();
  const root = resolveRestrictedSessionTmpDir(nativeSessionId(thread.id));
  directories.push(root);
  await mkdir(root, { recursive: true });
  await writeFile(join(root, "example.txt"), "session file");
  const service = new NativeLiveFileService({
    native,
    filesystem: new FileSystem(root),
    toolRoot: root,
    remoteDenyPaths: [],
  });
  const file = (await service.resolve("limited", thread.id, "./example.txt")).unwrap();
  expect(file.path).toBe("/tmp/example.txt");
  const response = await service.handle(new Request(`http://native${file.href}`), "limited");
  expect(await response?.text()).toBe("session file");
  for (const path of ["~/.bashrc", "/etc/passwd", "../example.txt", "/tmp/../etc/passwd"])
    expect((await service.resolve("limited", thread.id, path)).status).toBe("error");
  native.close();
});

test("workspace editing reads whole UTF-8 files, checks revisions, and preserves access boundaries", async () => {
  const { root, thread, service } = await liveFixture({
    participants: { outsider: "full" },
    denyPaths: ["secret.txt"],
  });
  const file = join(root, "config.yaml");
  const secret = join(root, "secret.txt");
  const initial = "# long file\n".repeat(7000);
  await writeFile(file, initial);
  await writeFile(secret, "secret");
  await writeFile(join(root, "binary.bin"), new Uint8Array([0, 255]));
  const tree = (await service.tree("owner", thread.id)).unwrap();
  expect(tree.paths).toContain("config.yaml");
  expect(tree.paths).not.toContain("secret.txt");
  const doc = (await service.document("owner", thread.id, "config.yaml")).unwrap();
  expect(doc.text).toBe(initial);
  const saved = (
    await service.saveDocument("owner", {
      threadId: thread.id,
      path: file,
      expectedRevision: doc.revision,
      text: "enabled: true\n",
    })
  ).unwrap();
  expect(saved.revision).not.toBe(doc.revision);
  expect((await service.document("owner", thread.id, file)).unwrap().text).toBe("enabled: true\n");
  await writeFile(file, "agent: changed\n");
  expect(
    (
      await service.saveDocument("owner", {
        threadId: thread.id,
        path: file,
        expectedRevision: saved.revision,
        text: "stale\n",
      })
    ).isErr(),
  ).toBe(true);
  expect((await service.document("owner", thread.id, file)).unwrap().text).toBe("agent: changed\n");
  expect((await service.document("outsider", thread.id, file)).isErr()).toBe(true);
  expect((await service.tree("outsider", thread.id)).isErr()).toBe(true);
  expect(
    (
      await service.saveDocument("outsider", {
        threadId: thread.id,
        path: file,
        expectedRevision: saved.revision,
        text: "no",
      })
    ).isErr(),
  ).toBe(true);
  expect((await service.document("owner", thread.id, secret)).isErr()).toBe(true);
  expect((await service.document("owner", thread.id, "binary.bin")).isErr()).toBe(true);
  await writeFile(join(root, "too-large.txt"), "x".repeat(262_145));
  expect((await service.document("owner", thread.id, "too-large.txt")).isErr()).toBe(true);
  expect(
    (
      await service.saveDocument("owner", {
        threadId: thread.id,
        path: file,
        expectedRevision: saved.revision,
        text: "\u0001".repeat(262_145),
      })
    ).isErr(),
  ).toBe(true);
  await rm(file);
  expect(
    (
      await service.saveDocument("owner", {
        threadId: thread.id,
        path: file,
        expectedRevision: saved.revision,
        text: "no recreation",
      })
    ).isErr(),
  ).toBe(true);
});

test("competing saves against one revision let exactly one write land", async () => {
  const { root, thread, service } = await liveFixture();
  const file = join(root, "notes.txt");
  await writeFile(file, "start\n");
  const { revision } = (await service.document("owner", thread.id, file)).unwrap();
  const results = await Promise.all(
    ["first\n", "second\n"].map((text) =>
      service.saveDocument("owner", {
        threadId: thread.id,
        path: file,
        expectedRevision: revision,
        text,
      }),
    ),
  );
  const saved = results.filter((result) => result.isOk());
  const conflicts = results.filter((result) => result.isErr());
  expect(saved).toHaveLength(1);
  expect(conflicts).toHaveLength(1);
  expect(conflicts[0]?.error).toMatchObject({ code: "conflict" });
  expect(saved.map((result) => result.value.text)).toEqual([await readFile(file, "utf8")]);
});

test("restricted editing rejects symlinks that leave the session directory", async () => {
  const outside = await mkdtemp(join(tmpdir(), "lilac-editor-outside-"));
  directories.push(outside);
  const target = join(outside, "target.txt");
  await writeFile(target, "outside");
  const native = new NativeStore(new Database(":memory:"));
  native.initialize().unwrap();
  native
    .upsertUser({
      id: "limited",
      providerId: "limited",
      role: "participant",
      toolMode: "restricted",
      displayName: "Limited",
    })
    .unwrap();
  const thread = native.createThread("limited", { commandId: "restricted-editor" }).unwrap();
  const root = resolveRestrictedSessionTmpDir(nativeSessionId(thread.id));
  directories.push(root);
  await mkdir(root, { recursive: true });
  await writeFile(join(root, "inside.txt"), "inside");
  await symlink(target, join(root, "link.txt"));
  const service = new NativeLiveFileService({
    native,
    filesystem: new FileSystem(root),
    toolRoot: root,
    remoteDenyPaths: [],
  });
  expect((await service.document("limited", thread.id, "/tmp/inside.txt")).unwrap().text).toBe(
    "inside",
  );
  expect((await service.document("limited", thread.id, "/tmp/link.txt")).isErr()).toBe(true);
  expect(
    (
      await service.saveDocument("limited", {
        threadId: thread.id,
        path: "/tmp/link.txt",
        expectedRevision: "any",
        text: "overwritten",
      })
    ).isErr(),
  ).toBe(true);
  expect(await readFile(target, "utf8")).toBe("outside");
  native.close();
});

test("editing keeps deny paths for symlinks inside denied directories", async () => {
  const { root, thread, service } = await liveFixture({ denyPaths: ["private"] });
  const outside = await mkdtemp(join(tmpdir(), "lilac-editor-deny-target-"));
  directories.push(outside);
  const target = join(outside, "target.txt");
  await writeFile(target, "outside");
  await mkdir(join(root, "private"));
  const link = join(root, "private", "link.txt");
  await symlink(target, link);
  const { revision } = (await service.document("owner", thread.id, target)).unwrap();
  expect((await service.document("owner", thread.id, link)).isErr()).toBe(true);
  expect(
    (
      await service.saveDocument("owner", {
        threadId: thread.id,
        path: link,
        expectedRevision: revision,
        text: "overwritten",
      })
    ).isErr(),
  ).toBe(true);
  expect(await readFile(target, "utf8")).toBe("outside");
});

test("run file reads use the run's access, not the thread starter's", async () => {
  const { root: workspace, thread, service } = await liveFixture();
  await writeFile(join(workspace, "page.html"), "<p>workspace</p>");
  const sessionId = `run-file-${crypto.randomUUID()}`;
  const sessionRoot = resolveRestrictedSessionTmpDir(sessionId);
  directories.push(sessionRoot);
  await mkdir(sessionRoot, { recursive: true });
  await writeFile(join(sessionRoot, "page.html"), "<p>session</p>");
  await symlink(join(workspace, "page.html"), join(sessionRoot, "link.html"));
  const read = (path: string, safetyMode: "trusted" | "restricted", maxBytes = 1024) =>
    service.readRunFile("owner", thread.id, path, { sessionId, safetyMode }, maxBytes);
  const text = async (result: ReturnType<typeof read>) =>
    new TextDecoder().decode((await result).unwrap().bytes);

  expect(await text(read("page.html", "trusted"))).toBe("<p>workspace</p>");
  expect(await text(read("/tmp/page.html", "restricted"))).toBe("<p>session</p>");
  expect(await text(read("page.html", "restricted"))).toBe("<p>session</p>");
  for (const path of [join(workspace, "page.html"), "/tmp/link.html", "~/page.html"])
    expect((await read(path, "restricted")).status).toBe("error");
  const oversized = await read("page.html", "trusted", 4);
  expect(oversized.match({ ok: () => "", err: (error) => error.message })).toBe(
    "File exceeds the preview size limit",
  );
});

test("without a thread, trusted users browse and edit the workspace and restricted users cannot", async () => {
  const { root, service } = await liveFixture({
    participants: { member: "full", restricted: "restricted" },
    denyPaths: ["secret.txt"],
  });
  await writeFile(join(root, "notes.txt"), "before");
  await writeFile(join(root, "secret.txt"), "secret");
  const tree = (await service.tree("owner", undefined)).unwrap();
  expect(tree).toEqual({ root, paths: ["notes.txt"], truncated: false });
  const document = (await service.document("owner", undefined, "notes.txt")).unwrap();
  const saved = (
    await service.saveDocument("owner", {
      path: "notes.txt",
      text: "after",
      expectedRevision: document.revision,
    })
  ).unwrap();
  const resolved = (await service.resolve("owner", undefined, "notes.txt")).unwrap();
  const pathId = resolved.href.slice("/api/files/".length);
  expect(new TextDecoder().decode((await service.read("owner", pathId)).unwrap().bytes)).toBe(
    "after",
  );
  expect((await service.read("member", pathId)).isErr()).toBe(true);
  expect((await service.document("owner", undefined, "secret.txt")).isErr()).toBe(true);

  for (const denied of [
    await service.tree("restricted", undefined),
    await service.document("restricted", undefined, "notes.txt"),
    await service.resolve("restricted", undefined, "notes.txt"),
    await service.saveDocument("restricted", {
      path: "notes.txt",
      text: "no",
      expectedRevision: saved.revision,
    }),
  ])
    expect(denied.isErr() ? denied.error : undefined).toMatchObject({ code: "forbidden" });
  expect(await readFile(join(root, "notes.txt"), "utf8")).toBe("after");
});
