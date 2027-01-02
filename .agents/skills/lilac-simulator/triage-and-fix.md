# Triage and fix

Resolves one closed **handle** of findings on a branch: trace every finding to its **root causes**, route user-facing preference decisions to the user first, fix the confirmed causes, and verify once.

## Freeze the scope

The input handle defines the complete scope of this run.

- Resolve only the findings in the handle.
- Save any unrelated failure met along the way as a case file (with a one-line note on what it shows) and list its handle in the final report for a future run.
- Run no campaigns. Random cases serve only to test a fix, with a count fixed before they start.
- Treat a newly failing case as a regression of this branch only with causal evidence in the branch's diff. Fixing a bug shifts virtual timing and PRNG draws, so failing on the branch while passing on base alone is not proof of a regression.

## Phase 1: Trace every finding

Inspect **every** finding in the handle, including entries auto-marked `harness` or `infrastructure` (the runner assigns those automatically for `defect`, `nondeterministic`, and `host` failures).

1. **Inventory and dedupe.** Read `report.md` (or run `bun run fuzz:report <campaign>`). Match against `KNOWN-LIMITS.md` and `OPEN-FAULTS.md` in `apps/core/tests/simulation` by root cause, not merely by failed check name.
2. **Reproduce on the original build** with `bun run fuzz:replay <case.json> --strict` (for a handle from another machine, pass `--root <local-checkout-of-revision>` instead of relying on `settings.root` in `campaign.json`):
   - Exit `1` with a `FAILS` line: reproduced. Without one, the recording is from another `SIMULATOR_VERSION` and was refused: replay it with `--root` on a checkout of its commit.
   - Exit `2`: recorded faults never occurred; proves nothing.
   - Exit `3`: simulator defect, limit exhaustion, or host failure.
   - Exit `4`: trace diverged on the original build (nondeterminism fault).
   - A revision that ends in `+changes`, as in `open-faults/`, has no build to go back to: replay it on HEAD without `--strict`, with the allowance that `OPEN-FAULTS.md` names turned off.
3. **Check the current branch.** Replay on HEAD. If a case passes with every recorded condition (exit `0`), name the commit that fixed it.
4. **Examine all causes and variants** under `findings/<ID>` — one finding groups a failed check and can hold multiple root causes. Keep a working record keyed by **root cause** (referencing campaign ID, finding ID, and variant files); `fuzz:report --mark` holds only one status and note per finding, so use it at most as a coarse summary.
5. **Find the first wrong step.** Compare the failed check against the owning module's contract; the check, settle condition, or service model can be wrong (question this first on long pauses, skipped days, and work started before a fault).
   - When the trace is ambiguous, confirm the root cause with a minimal isolated change before committing to a fix.
   - When a service model's parity with real behavior is in doubt, run a focused check against real Core or real Redis (pass `--confirmed` only after that reproduces it).

**Phase 1 is complete** when every finding in the handle is mapped to its root causes and classified as **stability fix**, **simulator fault**, **user decision**, **candidate known limit**, or **unclear**.

## Route decisions to the user first

The goal is a more stable system:

- **Fix by default:** infer and implement the fix for clear stability or correctness faults (lost messages or answers, crashes, hangs, corrupted state, leaked handles, or clearly wrong simulator checks).
- **Route to the user first** — batched in one message before changing those behaviors — when:
  - fixing a root cause changes **user-facing behavior** and the right behavior depends on **preference** rather than a clear invariant,
  - the fix crosses an `AGENTS.md` gate (new config option, dependency, subsystem, or filesystem/plugin contract; or a wire/stored-data contract notice), or
  - a real fault needs such an implausible fault chain (state it in real terms, e.g. "host freezes twice for five minutes during one send") or has such minor impact that accepting it as a **known limit** is likely better than patching it.

Unambiguous fixes that do not depend on pending answers may proceed immediately. Record accepted known limits in `apps/core/tests/simulation/KNOWN-LIMITS.md` on the branch. Leave **unclear** root causes unfixed and report what was ruled out.

## Phase 2: Fix each confirmed root cause

1. **Make it red first:** add a small unit test or minimal regression case that fails for this root cause.
2. **Fix in the owning package.** Also fix sibling sites that share the demonstrated root cause (leave unrelated nearby code alone).
   - If a symptom recurs after an earlier fix, stop adding exceptions: list every path that can reach it and replace them with one structural rule.
3. **Make it green and judge the replay:**

   | Replay on fixed branch | Required action |
   | --- | --- |
   | Exit `0` (pass) | Accept with the **red**→green test |
   | Exit `1` (same failure) | Keep fixing |
   | Exit `2` (inconclusive) or refused | Verify the missing recorded decisions vanished because the fix eliminated the buggy path (not a timing shift), and require the **red**→green test |
   | Exit `1` (different failure) or `3`/`4` | Treat as a separate failure unless causally introduced by this branch's diff |

4. **Run affected plants** with `bun run fuzz:plants <names>`. Add a plant for any new simulator check.
5. **Keep simulator changes visible:** isolate simulator check/model fixes (separate commit when committing, and their own section in the report) with a test or plant proving the real fault is still caught. Leave `SIMULATOR_VERSION` unchanged mid-run while replaying findings from the handle.

## Verify once and report

Run final checks once on the final head:

- Replay every item in the handle (or run its **red**→green test where the recording is refused or legitimately exits `2`), naming any item that has neither.
- `bun run check`, plus `bun run test:simulator` when simulator code changed.
- `bun run test:e2e`, `bun run test:resilience`, and `bun run test:stress` when delivery, storage, startup, or shutdown changed.
- Full `bun run fuzz:plants` only when the simulator's random choices shifted.

**The run is complete** when every in-scope root cause is proven (or explicitly deferred/unclear) and the required checks pass. Report:

- each root cause with its verdict, code location, and proof,
- any simulator-check or contract changes,
- any `KNOWN-LIMITS.md` additions,
- any deferred handles saved for a future run, and
- any remaining unclear items.

Stop at the verified branch and report. Commit, open a PR, or push only when the user asks.
