import { captureError } from "@stanley2058/lilac-utils/error-capture";
import {
  discoverSkills,
  env,
  findWorkspaceRootResult,
  formatAvailableSkillsSection,
  isPanic,
  skillAvailableOn,
} from "@stanley2058/lilac-utils";
import { Result } from "better-result";

export async function maybeBuildSkillsSectionForPrimary(
  requestClient: string,
  authenticatedOriginPlatform?: string,
): Promise<string | null> {
  const workspaceRoot = findWorkspaceRootResult();
  const root = workspaceRoot.match({ ok: (value) => value, err: () => null });
  if (root === null) return null;

  const attempt = await Result.tryPromise({
    try: async () => {
      const { skills } = await discoverSkills({
        workspaceRoot: root,
        dataDir: env.dataDir,
      });
      return formatAvailableSkillsSection(
        skills.filter((skill) =>
          skillAvailableOn(skill, requestClient, authenticatedOriginPlatform),
        ),
      );
    },
    catch: captureError,
  });

  if (attempt.isErr()) {
    const cause = attempt.error.cause;
    if (isPanic(cause)) throw cause;
    // Skill discovery must not prevent the agent from running.
    return null;
  }
  return attempt.value;
}
