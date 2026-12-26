import { describe, expect, test } from "bun:test";
import { coreScopePids, inScope } from "./core";

describe("stress process cleanup", () => {
  const core = { directory: "/cases/1234-a1b2c3d4", launches: 2 };
  const unit = "lilac-stress-1234-a1b2c3d4-2";
  const group = `/user.slice/app.slice/${unit}.scope`;

  test.each([
    "",
    "/",
    "/user.slice/app.slice",
    "/user.slice/lilac-stress-1234-a1b2c3d4-1.scope",
    "/user.slice/lilac-stress-5678-a1b2c3d4-2.scope",
    "/user.slice/lilac-stress-1234-a1b2c3d4-sampler-2.scope",
    `${group}/other.scope`,
  ])("does not read a process list outside the current launch (%s)", async (cgroup) => {
    const reads: string[] = [];
    const pids = await coreScopePids(core, cgroup, async (file) => {
      reads.push(file);
      return "123\n";
    });
    expect(reads).toEqual([]);
    expect(pids).toEqual([]);
  });

  test("reads only positive PIDs from the launched scope", async () => {
    expect(inScope(core.directory, String(core.launches))).toContain(`--unit=${unit}`);
    const reads: string[] = [];
    const pids = await coreScopePids(core, group, async (file) => {
      reads.push(file);
      return "123\n0\n-1\n456\n";
    });
    expect(reads).toEqual([`/sys/fs/cgroup${group}/cgroup.procs`]);
    expect(pids).toEqual([123, 456]);
  });
});
