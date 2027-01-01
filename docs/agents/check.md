# Repository check

## Tests that can fail under load

These tests have failed inside `bun run check` with no related change, then passed alone and on the next run:

| Test file | Symptom |
| --- | --- |
| `apps/core/tests/tool-server-create-tool-server.test.ts` | Health returns 503, or `live` or `ready` is false. Liveness reads the memory of the test process |
| `packages/execution/tests/jobs/job-service.test.ts` | A killed child is still alive |
| `packages/execution/tests/job.test.ts`, "runs a restricted session's job in restricted Bash" | `exitCode` is -1. Another checkout runs the same test, and both use one folder in `/tmp/lilac-restricted` |
| `packages/execution/tests/job.test.ts`, "becomes an await job of the same process" | Seen once |
| `apps/core/tests/surface/bridge/bus-agent-runner-deferred-questions.test.ts`, "stops await jobs when an interrupt cancels the run" | `stopReason` is null |
| `apps/core/tests/surface/native/integration-history.test.ts`, "permanent DM compacts through the real runner" | No complete compaction part |

If only these fail, run the file alone. If it passes, run `bun run check` again; the check must pass before a commit.
If it fails again, compare with the base commit before you call it a flake.

## Speed

In December 2026 the uncached check went from 26 s to 11 s on a 32-thread machine. The tests of the simulator have
since brought it to just under 30 s. Memory stalls limit it, not cores, so look for less work per test instead of more
workers. Wall time barely moves for small gains; compare instructions with `perf stat -e instructions:u`.

These gave no gain:

- JavaScriptCore JIT, garbage collection, and marker settings; `GOMAXPROCS`; mimalloc and huge page settings
- 12 to 24 Core workers, or grouping test files by directory or by heavy imports
- `bun test --aot`, merged tsrs programs, pooling the workspaces other than Core
- Removing `fsync`, or `Database.deserialize`

Keep the tsrs typecheck gates: `oxlint --type-check` misses errors that they find. Do not weaken a test to save time.
The five separate crash tests and the 2M-line filesystem test are deliberate.
