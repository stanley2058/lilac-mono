# Open faults

Real faults of production that the simulator has found and that nobody has fixed or accepted yet. A fault that the user
accepts moves to [KNOWN-LIMITS.md](KNOWN-LIMITS.md). Remove an entry, its allowance and its case when it is fixed. The
case can then become a regression.

An **allowance** is code of the simulator that lets a fault pass, so that campaigns go on to find others. Turn it off to
see the fault. The **case** is in [open-faults](open-faults): `bun run fuzz:replay <file>` from the root fails with it
once the allowance is off. The cases come from a working tree, so leave `--strict` out. A fault without an allowance can
come up in any campaign.

## Restricted conversations

### Restricted Bash changes the real workspace

- **Effect:** `bash` of a restricted agent writes to, and deletes from, the workspace. The help of the setting says that
  such changes are discarded.
- **Decision:** it must not change the workspace.
- **Cause:** `bashToolWithCwd` in `packages/execution/src/bash.ts` takes `workspaceWrites ?? true`, and only subagent
  profiles set it. A test in `bash.test.ts` expects the write and has to change with it.
- **Allowance:** `restrictedBashChangesTheWorkspace` in `scenarios/core/safety-faults.ts`.
- **Case:** `restricted-bash-changes-the-workspace.json`

### A restricted request goes on as a trusted one

- **Effect:** Core ends during a restricted request, and the setting is changed to trusted before the next start. The
  request then goes on with all tools.
- **Cause:** `resumeAcceptedDelivery` in `bus-agent-runner.ts` restores no safety mode, so the run resolves it anew.
- **Allowance:** `recoveryTakesTheNewSafetyMode` in `scenarios/core/safety-faults.ts`.
- **Case:** `recovery-takes-the-new-safety-mode.json`

### A trusted request goes on as a restricted one

- **Effect:** the opposite, when the stored identity of the request is missing. It fails safe, so this is minor.
- **Cause:** `restoredSafetyMode: "restricted"` in the same function.
- **Allowance:** none.
- **Case:** `resumed-request-is-restricted.json`

## Lost, repeated and stuck answers

### A request is lost and its native conversation is stuck

- **Effect:** a request fails before it starts, and Core restarts while Redis is away. The turn stays active for good, and
  messages after it wait. The code path is the same for Discord.
- **Cause:** `endFailedIntake` in `bus-agent-runner.ts` holds the end of such a request in memory only.
- **Allowance:** none.
- **Case:** `held-end-is-lost.json`

### A restart deletes a finished answer

- **Effect:** the answer is in the chat, and the next life of Core deletes it.
- **Cause:** Core creates its placeholder again with the same nonce, Discord returns the message that is there, which by
  then is the whole answer, and Core treats it as the placeholder (`replaceEarlierContent` and its callers in
  `packages/surface-discord/src/output/discord-output-stream.ts`).
- **Allowance:** none.
- **Cases:** `answer-is-deleted-as-a-placeholder.json`. In `answer-is-missing.json` an answer is missing at the end, which
  is probably the same fault.

### An answer is posted twice

- **Effect:** two bot messages hold the same answer.
- **Cause:** not traced to the end. In the first and the third case the answer is in the chat, its user deletes the message,
  and Core restarts after the output stream is gone. It then posts the stored answer again. In the second the user stops
  the run while Core posts its answer.
- **Allowance:** none.
- **Cases:** `answer-comes-twice.json`, `answer-comes-twice-2.json`, `answer-comes-twice-3.json`

### An answer keeps the note that its rest is lost

- **Effect:** Core has the whole answer, but the chat shows a part of it with the note.
- **Cause:** not traced. Core restarts many times, and the output stream is gone.
- **Allowance:** none.
- **Case:** `answer-stays-incomplete.json`

### Core shuts down when it cannot look for an earlier failure notice

- **Effect:** during a Discord outage the start of an answer rejects, and Core shuts down.
- **Cause:** `findUnheardNotice` in `apps/core/src/surface/bridge/subscribe-from-bus.ts` rethrows an error of the search
  that carries a time to retry after.
- **Allowance:** none. It comes up as a `defect` of the run.
- **Case:** none, its recording is too large to keep here. It needs a failure notice whose send got no reply, a
  restart, and an outage of Discord during the search.

### `read` of a stalled remote file never ends

- **Effect:** the server stops sending, `read` waits without a limit, and its conversation waits with it.
- **Cause:** `readRemoteMedia` in `packages/execution/src/fs/remote-media-download.ts` has no time limit.
- **Allowance:** `ALLOWS_ENDLESS_DOWNLOADS` in `models/tools/web-service.ts`.
- **Case:** `remote-media-read-never-ends.json`

## Prompts and tools

### A message is in the next prompt twice

- **Effect:** a message and a scheduled run steer a request together. The next request has the message twice.
- **Cause:** `mergeUserMessages` in `packages/agent/agent-runtime-support.ts` joins the two, and `splitInput` in
  `packages/surface-discord/src/discord-input.ts` takes the run for a part of the message, so history does not know it.
- **Allowance:** `isGluedToARun` in `scenarios/core/schedule-defects.ts`.
- **Case:** `message-with-a-run-is-in-the-prompt-twice.json`

### A turn comes again after the summary that has it

- **Effect:** Core ends several times while two requests of a conversation wait, and both compact their prompts. The next
  prompt has the summary of the second request, which covers the first, and after it the turn of the first once more.
- **Cause:** not traced to the end. History puts the two stored turns in the wrong order, and takes no note that the
  summary of one has the other.
- **Allowance:** none for this order. `repeatedResult` in `scenarios/core/model-checks.ts` allows one summary next to the
  turn that it has.
- **Case:** `compacted-turn-comes-after-its-summary.json`

### The answer to a workflow is also in the prompt of another request

- **Effect:** a message that has answered a waiting workflow is given to the agent as a new message too.
- **Cause:** not traced.
- **Allowance:** none.
- **Case:** `workflow-answer-is-in-another-prompt.json`

### A damaged scheduled run is tried in vain

- **Effect:** the stored request of a run is damaged before it is published. Each later attempt is refused. A one-time
  schedule tries for up to a week and its run is lost.
- **Cause:** `#settleFailedPreparation` in `packages/request-delivery/src/coordinator.ts` refuses the same identifier each
  time, and the schedule never takes another.
- **Allowance:** `isRefusedForGood` in `scenarios/core/schedule-defects.ts`.
- **Case:** none, its recording is too large to keep here. With the allowance off, campaigns of `core` with `extra=schedules`
  and damaged rows find it.

### A failed lookup counts as a failed check of a schedule

- **Effect:** the database of a native conversation cannot be read when the check of its schedule is due. The check counts
  as failed without a try, and the agent hears that its conversation can no longer run commands.
- **Cause:** `canRunCommands` in `packages/surface-native/src/runtime.ts` answers no for each error.
- **Allowance:** `isFailedWithoutATry` in `scenarios/core/schedule-defects.ts`.
- **Case:** `failed-lookup-counts-as-failed-check.json`

### An unsure send is called retryable

- **Effect:** the reply of Discord to a send is lost. The tool says that it failed and can be tried again, not that the
  message can be there, so an agent sends it twice.
- **Cause:** `surfaceFailure` in `apps/core/src/tool-server/tools/surface.ts`.
- **Allowance:** `ALLOWS_UNTOLD_SENDS` in `scenarios/core/tool-message-checks.ts`.
- **Case:** `unsure-send-is-retryable.json`

### An unsure relay from the web to Discord is told as a plain failure

- **Effect:** the reply of Discord to the message is lost. The message is in the chat, but the agent reads only "500" or
  that the connection was closed, so it can send it again.
- **Cause:** the mapping of Discord errors in `packages/surface-discord/src/discord-adapter.ts`, used by
  `sendRelayMessage`, keeps the bare text of the error. Likely fixed together with the entry above.
- **Allowance:** `BARE_ERROR` in `scenarios/surfaces/relay-checks.ts`.
- **Case:** `unsure-relay-is-told-as-failed.json`

### A relay that a crash cuts off is read as an answer of the agent

- **Effect:** Core crashes after Discord has a message from the web and before Core knows its ID. Later prompts give that
  message to the model as one that it wrote itself, not as one of the user.
- **Cause:** `relayFor` in `packages/surface-discord/src/discord-adapter.ts` knows a relay by its stored message ID, or by
  the nonce of the gateway event. Core misses that event while it is down, so the relay never gets its ID.
- **Allowance:** none. It needs a crash in that short time.
- **Case:** `relay-is-read-as-an-answer.json`

### A follow-up forgets the model of its subagent

- **Effect:** a subagent was ordered with another model. A follow-up without a model, sent while that run still waits, goes
  to the main model.
- **Cause:** `followUpSubagent` in `apps/core/src/tools/orchestrate.ts` reads the model from a policy that is not there yet.
- **Allowance:** `ALLOWS_FORGOTTEN_MODELS` in `scenarios/core/subagent-look-checks.ts`.
- **Case:** `follow-up-forgets-its-model.json`

### `fetch` calls a refused connection an internal failure

- **Effect:** the agent is told of a fault of Core instead of one of the server.
- **Cause:** the direct request in `packages/web-tools/src/web/direct-http-page-acquisition.ts` rejects.
- **Allowance:** none, and no check judges the text.
- **Case:** none.

## What the native page shows

### A steer that the agent has read is shown as too late

- **Effect:** the steer arrives as its run ends. The agent has it in its prompt, and the page says that the target had ended.
- **Cause:** the test of `thread.activeRunId` for a steer in `packages/surface-native/src/execution.ts`.
- **Allowance:** none.
- **Case:** `read-steer-is-shown-as-target-ended.json`

### A subagent stays "running" in the activity of a complete turn

- **Cause:** `publishNativeToolActivity` in `bus-agent-runner.ts` gets the progress of a deferred subagent and never its end.
- **Allowance:** `ENDS_ELSEWHERE` in `scenarios/native/activity-checks.ts`. Keep it on to see the other faults of this
  section, because this one comes first in most cases.
- **Case:** `subagent-activity-stays-running.json`

### Stop on the native page leaves subagents running

- **Effect:** they go on for up to 60 seconds, until Core looks for those without a parent. Stop on Discord ends them.
- **Cause:** `cancelNativeSession` in `bus-agent-runner.ts` does not cancel the subagents of the run.
- **Allowance:** `nativeStopLeavesSubagents` in `scenarios/native/subagent-extra.ts`.
- **Case:** `native-stop-leaves-subagents.json`

### The mark of a finished workflow stays until Core restarts

- **Cause:** the trim in `packages/event-bus/redis-streams-bus.ts` removes what all groups have acknowledged. The native
  surface reads the events of workflows without a group, and can miss the last one.
- **Allowance:** `hasMissedWorkflowEvents` in `scenarios/native/losses.ts`.
- **Case:** `workflow-mark-stays.json`

### A tool that did not stop vanishes from the page

- **Effect:** the agent goes on without the tool, and its call is gone from the turn although the agent still knows it. A
  tool of the same step that had already ended goes too.
- **Cause:** on `messages_reset`, `bus-agent-runner.ts` resets the whole step of the page (`nativeOutput?.reset`), also when
  the step keeps its calls.
- **Allowance:** `LOST_WITH_ITS_STEP` and `resetSteps` in `scenarios/native/activity-checks.ts`.
- **Cases:** `unstopped-tool-leaves-the-page.json`, `finished-tool-leaves-the-page.json`. In `sent-file-is-missing.json` a sent file is missing after a restart,
  which probably has the same cause.

### A silent scheduled run leaves its card

- **Effect:** the agent of a scheduled run writes something and then calls `skip_reply`. The text goes and the card stays
  alone, although such a run is to leave no trace.
- **Cause:** `resetAttempt` in `packages/surface-native/src/output-projection.ts` removes the text only.
- **Allowance:** `keepsItsCard` in `scenarios/native/schedule-defects.ts`. Campaigns do not draw `conduct=varied`
  together with schedules, which this needs.
- **Case:** `silenced-run-keeps-its-card.json`

### A cancelled subagent is shown as failed or complete

- **Effect:** its page is wrong until somebody opens it again.
- **Cause:** `settle` in `packages/surface-native/src/subagents.ts`: the end of the request can come before that of the run,
  or write over it.
- **Allowance:** `#isOverwritten` in `scenarios/native/agent-views.ts`.
- **Case:** `cancelled-subagent-is-shown-as-failed.json`

## Needs a decision

### A guest reaches Discord with the account of the owner

- **Effect:** the owner of a native conversation lets somebody else write in it. The agent then reads and writes on Discord
  with the linked account of the owner, also when the guest asks.
- **Cause:** a run acts for the starter of its conversation (`authenticatedActor` in
  `packages/surface-native/src/execution.ts`). This looks intended, and nothing says so.
- **Allowance:** `#userOf` in `scenarios/surfaces/relay-checks.ts` takes the starter for the user.
- **Case:** `guest-uses-the-account-of-the-owner.json`

### A host that sleeps during an upload fails the run of a workflow

- **Effect:** the agent of a workflow has done its work, the host is suspended for 25 hours while Core begins to store the
  result, and the run fails with "Workflow artifact start-upload failed".
- **Cause:** the staged upload of `packages/workflow/src/workflow-artifact-store.ts` is over when the host wakes, and nothing
  tries it again.
- **Allowance:** none. It needs so much at once that it may be a limit to accept.
- **Case:** `suspended-upload-fails-its-run.json`

## Not simulated

- `generate.video` writes to the final name of its file (`apps/core/src/tool-server/tools/generate.ts`), so a crash can
  leave a part of a video under it.
