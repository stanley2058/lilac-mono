# Open faults

Real faults of production that the simulator has found and that nobody has fixed or accepted yet. A fault that the user
accepts moves to [KNOWN-LIMITS.md](KNOWN-LIMITS.md). Remove an entry, its allowance and its case when it is fixed. The
case can then become a regression.

Keep a minimized case with each open fault when possible. To reproduce it, disable its allowance and
run `bun run fuzz:replay <file>`. Promote fixed cases to [regressions](regressions) when their recorded
choices still exercise the fault, or retain a focused test of the same behavior.

## Not simulated

- `generate.video` writes to the final name of its file (`apps/core/src/tool-server/tools/generate.ts`), so a crash can
  leave a part of a video under it.
