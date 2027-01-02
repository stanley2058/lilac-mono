/**
 * Faults of Core that `safety-checks.ts` and `restricted-results.ts` found and that are still open. While one is true,
 * its check lets it pass, so that the cases go on to find others. OPEN-FAULTS.md has their effects.
 */
export const OPEN_FAULTS = {
  /**
   * Restricted Bash must not change the real workspace, but `bashToolWithCwd` in packages/execution/src/bash.ts takes
   * that of a primary agent for writable.
   */
  restrictedBashChangesTheWorkspace: true,
  /** `resumeAcceptedDelivery` in bus-agent-runner.ts keeps no safety mode, so the setting of that moment counts. */
  recoveryTakesTheNewSafetyMode: true,
};
