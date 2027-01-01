# Campaign

Searches one commit under simulated faults within a fixed budget and returns a durable **handle**. Leave tracing and code changes to [triage and fix](triage-and-fix.md).

## Steps

1. **Choose the commit.** Run against the latest shipped commit on the default branch. Target an unshipped branch only when the user asks for it.
2. **Fix the budget before starting:** set `--duration` or `--cases` and a worker count the host can spare.
3. **Run** `bun run fuzz` (or `--resume <campaign>` to continue an interrupted run). Leave finding triage marks as the runner writes them.
4. **Ensure the handle survives.** On a persistent host, the campaign directory path is the handle. On an ephemeral host (such as a temporary VM), persist the campaign directory somewhere durable before the host is torn down.

## Completion criterion

The campaign is complete when its budget is spent, `bun run fuzz:report <campaign>` writes `report.md`, and you return:

- the durable handle (campaign directory and `report.md` paths),
- the tested commit SHA, cases run, and simulated days, and
- one line per finding with its ID and kind.
