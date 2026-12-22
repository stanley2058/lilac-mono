# Plans

This directory contains work that has not shipped. Current behavior belongs in `PROJECT.md`; manual Core
config upgrades belong in `docs/core-config-migrations.md`; persisted-data, wire, and protocol
consequences belong in `MIGRATIONS.md`. Completed and superseded plans are removed after their durable
facts are incorporated into those documents and remain available in Git history.

## Active

- [Native remote runner](remote-runner.md): replace the JS SSH runners with a Rust binary that Core
  uploads, and make remote commands cancellable.
- [Stress harness](stress-harness.md): send large data through a real Core and every surface, and report where
  it loses data, stops, or cannot start again. The first lane has shipped.

Only plans listed under **Active** are repository-wide implementation plans. A task-specific plan is
authoritative only when the user explicitly approves it for that task.

## Confirmed Residuals

These are confirmed non-active residuals only. They are not approved implementation plans or
promises to implement:

- Conversation-thread search has no top-N reranker beyond its current scoring pipeline.
- Core compaction-checkpoint persistence retains a stale `responseStartIndex` edge for cancelled or
  failed runs after canonical messages were replaced by compaction.
- Core tool-triggered checkpoint deletion depends on receiving the Discord gateway deletion event;
  the deletion tool does not unlink the checkpoint mapping directly.
- Persistent compaction checkpoints have limited end-to-end deletion and time-based cleanup coverage.
- A config patch that edits two blocks with different nonstandard indent widths can reformat untouched lines.
  `applyConfigPatch` tries one indentation shift for the whole patch. Values stay correct.
- A config patch that edits both ends of a file with more than about 2,000 lines loses the original spacing between
  the edits, because `commonConfigLines` leaves a region over `LCS_LIMIT` unpaired.

From the November 2026 audit:

- `drainSessionQueue` in the bus agent runner and `start()` in `create-core-runtime.ts` still need
  splitting into phases. So do `Chat`, `Workspace`, the Discord adapter and router, and the transcript
  store.
- The Named and Primary continuation binding code is duplicated.
- Workflow artifact cleanup releases ownership before the bytes are deleted. Fixing it needs a stored
  deletion-intent marker. `deleteWorkflowArtifactIfUnreferenced` has no production callers today.
- Native replay reads, subagent transcripts, and the initial discovery snapshot load full records
  instead of pages.
- Redis subscription groups from builds before the owner registration need manual cleanup.
- External file lookups by request hash list every transcript.
- The memory index can miss a turn write that does not bump the thread revision and lands in the same
  millisecond as the previous write. Every current write path bumps it.
- A Cancel that lands during finalization can leave its own delivery accepted.
- `oxc-transform-react` must move together with `@vitejs/plugin-react`; 6.2 and later need 0.152 up to,
  not including, 0.157.
- Bare `git checkout <name>` with an ambiguous name stays fail-open by design, as does Bash safety in
  general.
