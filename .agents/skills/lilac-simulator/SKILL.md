---
name: lilac-simulator
description: Run a Lilac deterministic simulation campaign, or triage and fix findings from a campaign directory, report, or recorded case file.
---

# Lilac simulator

The simulator runs as a two-step loop: **campaign** produces a durable **handle** of findings, and **triage and fix** resolves that closed handle on one branch.

Pick the mode from the request and read its file:

| Request | Mode | Output |
| --- | --- | --- |
| Search a commit for failures | [Campaign](campaign.md) | A durable handle (campaign path, `report.md`, tested commit) |
| Trace or fix findings from a handle | [Triage and fix](triage-and-fix.md) | Root causes, verified fixes on a branch, deferred handles, open decisions |

## Terms

- **Handle:** the campaign directory, `report.md`, or recorded case `.json` file(s) handed from one run to another, together with the commit that produced them.
- **Root cause:** what one fix changes. One finding can hold several root causes, and several findings can share one.
- **Red:** a small regression test or minimal case that fails for a root cause before the fix and passes after.
- **Known limit:** a real fault accepted by the user and recorded in `apps/core/tests/simulation/KNOWN-LIMITS.md` with its conditions and reason.
- **Open fault:** a real fault that waits for a fix, recorded in `apps/core/tests/simulation/OPEN-FAULTS.md` with its cause, allowance and case. Remove all three with the fix.

## Shared rules

- **A finished handle is the finish line.** Random search always finds another rare failure; a clean campaign is a measurement, not a gate for shipping fixes.
- **Stay in the mode.** Campaign searches and hands back a handle; triage and fix resolves only the given handle and saves unrelated failures as handles for a future run.
- **Propagate limits to subagents.** Include the mode, the closed handle, and the deferred-handle rule in every subagent brief.

CLI flags, scenarios, tool kits, exit codes, plants, and how to test one part while you build it live in `DEVELOPMENT.md` under "Deterministic simulation".
