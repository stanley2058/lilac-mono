import { mock } from "bun:test";

const modulePath = `${import.meta.dir}/../packages/utils/skills.ts`;
const original = { ...(await import("../packages/utils/skills")) };

/** Core lists the skills in the developer's home directory in its prompt, which can fill a small context window. */
void mock.module(modulePath, () => ({
  ...original,
  discoverSkills: (params: Parameters<typeof original.discoverSkills>[0]) =>
    original.discoverSkills({ homeDir: `${process.env.DATA_DIR}/no-home`, ...params }),
}));
