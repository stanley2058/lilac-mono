# Stress harness

Status: approved. Steps 1, 2, 3, and 5 are done, and step 6 for the browser. The terminal client is left out. Steps 4
and 7 wait. Written 2026-12-22 against `a8d54598`.

## Goal

Push large, awkward, and old data through a real Core process and every surface, and report each place
where the system loses data, stops, slows other sessions, or cannot start again.

The harness must find problems nobody listed in advance. So each case feeds generated data with a known
content hash, and one common audit runs after every case. A case does not carry its own idea of what can
go wrong.

## Non-goals

- Fixing product bugs. Each bug gets its own change, and that change updates the harness's known list.
- Real Discord, GitHub, or model providers. The fakes must enforce the limits of the real services.
- Absolute performance numbers. The harness compares sizes within one run.
- A new gate in `bun run check`, or a required check in pull-request CI.
- Computer-use containers, OAuth, voice, and macOS.

## What the inventory found

Ten code inventories covered the bus, runner, native server, clients, Discord and GitHub, memory, tools,
storage, workflows, and the runtime. They produced 165 ranked suspicions with some duplicates. Most were
reproduced with a probe, either in a real Core process or by calling the module.

Four patterns explain most of them:

1. **A write accepts what a read rejects.** Strict schemas run on read only. One row that does not decode
   then fails a whole list, a bootstrap, or startup.
2. **Adjacent layers count differently.** UTF-16 units, UTF-8 bytes, escaped JSON, base64, and tokens meet
   without conversion.
3. **Work repeats per delta, step, or minute over everything so far.** All sessions share one event loop, so
   one large item stops the others.
4. **A failure ends the consumer.** A relay, worker, or subscription stops, logs one line, and health stays
   green.

### Boundary map

These are the limits that disagree with a neighbor or have no guard. "None" means no limit was found.

| Path | Boundary | Limit | Neighbor or effect |
| --- | --- | --- | --- |
| Input | Native prompt | 65,536 UTF-16 units | WebSocket frame holds 2 MiB of UTF-8 |
| Input | `config.save`, `files.save` | 1,048,576 and 2,097,152 units | Same 2 MiB frame. A larger frame closes the socket with 1009 and fails every call in flight |
| Input | Discord active-channel burst | 8 messages reach the model | The debounce buffer has no limit |
| Input | GitHub command | 4,000 characters | GitHub accepts 65,536. The model sees a marker, the user is not told |
| Input | Discord context | 200 burst messages, 20 reply groups | Older messages are left out |
| Input | Delegated task | None | Workflow arguments stop at 262,144 bytes |
| Input | Workflow agent prompt | 1,000,000 units, 10,000 agents | One message of a run's child may have 16 MiB |
| Input | One CLI argument | 128 KiB | CLI stdin takes about 100 MiB of ASCII or 20 MiB of `<` |
| Bus | Event payload | None in Lilac | Redis stops at 512 MB |
| Bus | Publication claim | 30 s | Core restarts in 1 to 3 s and refuses to start while a claim lives |
| Bus | Subscription connections | 384 per process, no queue | 64 runs of 64 agents need 4,096. Core ends itself at 768 MiB, which about 500 waiting agents reach |
| Bus | `evt.request` | Never trimmed | The workflow engine reads it once for all agents, from its own start on |
| Bus | Delivery lease | 60 s, renewed every 15 s on the main loop | A stall longer than the lease can run a handler twice |
| Bus | Delivery retries | 5 attempts over about 15 s | Then a dead letter. Later events have already been applied |
| Model | Token estimate | 4 UTF-16 units per token | CJK is about 4 times too low |
| Model | Media total | 20 MiB of tool media | User attachments are not counted |
| Model | One WebSocket frame, or the unread backlog | 16 MiB or 256 frames on the fetch path | The native adapter has no limit |
| Tools | Inline preview | 40 KiB per result | No limit per step |
| Tools | Artifacts | 50 MiB per session | One larger artifact is accepted and evicts the rest |
| Tools | Job log | First 50 MiB | The end event promises the last 4 KiB |
| Tools | grep | 512 units shown per line, 1 MiB of ripgrep output per line | A longer line is cut or left out, with `truncated: true` |
| Tools | MCP result, tool count, schema size | None | Normalized synchronously |
| Workflow | Operation error | None on write | 16,384 units on read |
| Workflow | Operation lists | Oldest 1,000 | A run may have 10,000 agents |
| Native | Attachment name | 1,024 stored | 512 on the wire |
| Native | Message parts | None stored | 128 per message on the wire. Sync pages around it, `references.read` does not |
| Native | Catalog | Not counted | 256 models, 512 skills, 512 commands on the wire |
| Native | Replay budget | 229,376 bytes before reactor names | 262,144 bytes after them |
| Native | Tool detail and output | 8,192 and 4,000 units | Cut without a marker |
| Storage | Transcript retention | 10,000 rows, native rows included | Native rows are never victims, so other rows are deleted instead |
| Storage | Resource size | 512 MiB in | 8 MiB per file and 16 MiB per call out |
| Storage | Maintenance | 64 to 100 items per minute | Ignores the reported backlog |
| Process | Memory watchdog | 768 MiB of `heapUsed` | The container dies at 4 GiB RSS. RSS reached 4.3 GiB with 125 MiB of heap |
| Process | Worker heaps | 512 MiB for search and materializer, 768 MiB for summaries | Not visible from the main loop |
| Process | Redis health ping | 1 s | A stalled loop reports healthy Redis as down |
| Process | Shutdown deadline | 5 s | The timer runs on the loop it guards. Exits took 9 to 45 s |
| Client | RPC budget | Burst of 120, 64 in flight | One message with about 140 thread links closes the socket |

## Design

### Placement

`apps/core/tests/stress/`, with cases in `*.stress.ts`. Files under `tests/` skip the production architecture
rules, stay in Core's typecheck, and need no new workspace. No default test command matches the suffix.
`lilac/no-fixed-test-wait` still applies.

`bun test` is the runner. Root scripts start it: `test:stress`, `test:stress:full`, and later `test:stress:random`. Each
builds the workflow parser first and sets its own timeout and tier. An exported tier variable would change the cache key of every
`bun run check` gate. An edit under `tests/stress/` does rerun Core's test gate.

```text
apps/core/tests/stress/
  harness/core.ts        start, stop, and kill the production entry point under isolation
  harness/sampler.ts     separate process that records latency, memory, Redis, and disk
  harness/payload.ts     seeded generators and the content verifier
  harness/boundaries.ts  the limit table, and sizes around each limit
  harness/audit.ts       checks after every case, returned as verdicts
  harness/ladder.ts      one case at growing sizes, with stop rules
  harness/disk.ts        a small disk for the data directory
  harness/seed.ts        old state in bulk, copied from what one real action stored
  harness/faults.ts      kills and stops Core at a chosen reply from Redis
  harness/tools.ts       calls tools, then reads what they left out page by page
  harness/workflow.ts    starts workflow runs and reads what is stored about them
  harness/discord.ts     a lane that also talks through Discord
  harness/cdn.ts         a slow Discord file server
  harness/s3.ts          a slow S3 server
  harness/browser.ts     headless browser that counts calls, bytes, and frozen time in the page
  harness/known.ts       known failures by case and verdict
  fixtures/mcp-files.ts  MCP server that returns the text of a file
  *.stress.ts            the lanes below
```

### Process under test

The harness runs `apps/core/src/runtime/main.ts`. The e2e child entry has no memory watchdog, signal handlers,
or fatal handlers, so it hides several failures.

Core runs in `systemd-run --user --scope --collect -p MemoryMax=4G` with `bwrap` providing a private `/tmp`. Bash
spill files and MCP binaries ignore `TMPDIR`, so without this they land in the `/tmp` that live deployments use. The
harness refuses to run without both tools. A prototype on the development machine settled these details:

- `systemd-run` needs `DBUS_SESSION_BUS_ADDRESS` and `XDG_RUNTIME_DIR`, which `prepareCore` leaves out.
- Core's pid is the process in the scope whose `/proc/<pid>/exe` is Bun. The spawned pid belongs to `bwrap`, and
  signals sent to it do not reach Core's handlers.
- `main.ts` sends no ready message. The harness polls `/readyz`.

Each run gets its own Redis container, `DATA_DIR`, `HOME`, and workspace. The data directory is on disk under
`node_modules/.cache/lilac-stress/`, because `/tmp` here is memory-backed and hides fsync cost. One Redis database
is only ever paired with one `DATA_DIR`. The harness never reads `REDIS_URL` from the environment.

### Payloads

Every payload is a sequence of numbered records with a per-record hash. The verifier takes what arrived and
returns missing, repeated, reordered, and altered ranges. A marker excuses a gap only when it says how much is
missing. Each shape declares the changes it expects. Text that looks like a secret expects that value to be
redacted, and every other record to survive.

Shapes: ASCII lines, CJK, emoji and combining marks, one long line, newline runs, nested Markdown, tables, code
fences, `<` and quote-heavy text, base64, invalid UTF-8, terminal escapes, text that looks like a secret, and text
that starts with `data:`.

Sizes come from the limit table: `L - 1`, `L`, `L + 1`, and `2L`, computed in the unit that the next layer uses.
The table imports each constant that is exported and records the source location of the others.

### Tracing a payload

One tagged payload is checked at each hop that keeps it: the fake's inbound log, `cmd.request`, the delivery row,
the model request, the tool artifact, the transcript, the output stream, the native client, and the fake's outbound
log. The first hop with a missing record names the boundary at fault.

### Measuring

The sampler is its own process, so a busy harness cannot distort it. It records:

- latency of the tool server's `/versionz` every 50 ms, which shows event-loop stalls. `/healthz` waits for a Redis
  ping, so it cannot tell a stalled loop from a slow Redis
- `/readyz` with the operator token, for heap, lag, and failing checks
- RSS, peak RSS, CPU time, descriptors, and children from `/proc`
- Redis memory, stream lengths, pending entries, and dead letters
- sizes of SQLite files, blob directories, and `/tmp`

The `browser` lane also records the longest main-thread gap in the page and applies the same bound. The page must show
the end of an answer at most 5 s after Core has it.

In the prototype the longest `/versionz` gap was 45 to 113 ms on small turns, 4.5 s on a 512 KiB reply, and 9.2 s on a
1 MiB reply.

Growth uses instructions from `perf` and bytes written from `/proc`. CPU time for the same case varied by more than
2 times when the machine was busy, while written bytes stayed within a few percent. Without `perf`, only written bytes
count. Growth has two axes. The payload axis runs
`n`, `2n`, and `4n`. The history axis runs the same small turn against more and more unrelated state, where the cost
should stay flat. Both stop early at their time or memory budget.

### The audit

It runs after every case, once the system is idle.

| Verdict | Condition |
| --- | --- |
| `LOSS`, `CORRUPT` | The verifier found a gap without a valid marker, or an altered record |
| `REPEAT` | A record, a message, a tool effect, or a model call after a permanent error happened twice. The case declares which faults are transient |
| `FAILED` | Valid work within the documented limits ended in an error |
| `OPAQUE` | An oversize input was refused without naming the limit |
| `STUCK` | Accepted work did not end, or a work or fan-out group still has pending entries |
| `DEADLETTER` | An event that the case did not corrupt was dead-lettered |
| `EXIT` | Core exited without being asked. The audit restarts it and continues, because its own reads can cause this |
| `POISON` | A small follow-up in the same thread fails, a stored thread cannot be read, or Core is not ready on its first restart and still running 30 s later |
| `SHUTDOWN` | SIGTERM took longer than the bound, or the exit code was not 0 |
| `STALL` | The longest `/versionz` gap, without waits for the disk, passed the bound. Restarts are excluded and have their own bound |
| `GROWTH` | Cost passed the bound of its axis |
| `MEMORY` | Peak RSS passed the bound for the payload |
| `AMPLIFY` | Redis, SQLite, or wire bytes passed their multiple of the payload |
| `LEAK` | A credential reached the model. After one maintenance cycle, temporary files, children, descriptors, or expired rows stayed. Transcripts, lifecycle events, and output streams are kept by design, so they have an allowance per turn |
| `BLEED` | The canary changed or slowed |

`LEAK` needs a 60 s maintenance cycle, so it runs once per lane and once per 25 random cases.

The canary is one small Discord thread and one small native thread, created before the case. The audit reads them
and sends one message to each. It catches damage to sessions the case never touched.

Every readable path is tried for each stored thread: bootstrap, sync, hydrate, turn page, reference read, and
search. A fresh client must reach the same state as the client that was connected throughout.

### Known failures

A test asserts that its verdict list equals its `KNOWN` entry in `known.ts`. A new verdict fails the run. A fixed bug
also fails it, until the entry is removed. `test.failing` is not enough here, because a second fault would hide behind
the first.

Some known failures appear only in some runs, because of random timing or a value near a bound. `POSSIBLE` lists them
with a limit. Such a failure may be absent. It fails the run when it is over its limit, or when its detail does not
have the expected form.

### Changes to shared test helpers

All are off by default, so existing e2e scenarios keep their behavior.

- `prepareCore`: pass through the two variables that `systemd-run` needs.
- `ScriptedModel`: paced and streamed replies, delta size, reasoning, finish reason, empty replies, counted usage, a
  context limit that rejects like a provider, an embeddings route, explicit body and frame limits, and a mode that
  keeps digests instead of whole requests. Today it builds the whole reply first and reports 10 input tokens always.
- `FakeDiscord`: 429 and rate-limit headers, attachment bytes both ways, file count and size limits, empty-message
  rejection, and a second user.
- `FakeGithub`: 65,536-character comments, secondary rate limits, and `Link` headers.
- MCP fixture: tool count, schema size, result size, and framing.

No production code changes. Waits for the 30 s claim, 60 s maintenance cycle, and 60 s run lease are real.

## Lanes

| Lane | What it drives |
| --- | --- |
| `reply` | One model answer: size, delta size, shape, reasoning, tool-call arguments, parallel calls. To native, Discord, and GitHub |
| `input` | One request at each entry: native, Discord burst and reply chain, GitHub comment and issue body, delegated task, CLI stdin |
| `tools` | Bash, jobs, grep, read, patch, MCP, web, restricted Bash, SSH runner. Output size, long lines, binary, devices, and the artifact read back to its end |
| `history` | Many turns, compaction, CJK, images across steps, oversize rejections, steering queues |
| `state` | Seeded old state: 10,000 turns, 10,000 threads, 100,000 Discord messages, long `evt.request`, retention limits, then restart and one normal turn. Also state written by the previous release, so migrations run at size |
| `faults` | SIGKILL at each hop, SIGTERM under load, Redis stop, slow Redis, full disk, provider errors of growing size |
| `surfaces` | Discord 5xx and 429, GitHub 403, slow channels, webhook floods, messages sent while Core is down |
| `fanout` | Concurrent sessions, 64-wide workflows, 1,000 or more operations, triggers due together, many uploads |
| `memory` | Summaries, embeddings, search, and recall while Discord and native threads write |
| `storage` | Blob expiry, killed uploads, throttled S3, many attachments, the built Go launcher |
| `browser` | Headless browser: long streams, large tables, reconnect, scroll-back, quota errors |
| `roundtrip` | One corpus through Discord, a tool, a subagent, a workflow, and native, checked at every hop |
| `random` | Entry, shape, size, concurrency, and fault chosen from a printed seed |

`random` is the lane that looks for unknown problems. It reruns a failing case with half the size, then without its
fault, and prints the smallest case that still fails. Failures group by verdict and first bad hop.

## Calibration

The harness is only useful if it is sensitive and quiet. It must rediscover the failures below without a
case-specific check, and a small ordinary workload must produce no verdict.

Calibration runs Core from a worktree pinned at `a8d54598`, so product fixes do not remove the evidence. The same
cases then run on the current checkout, where a fixed bug must produce no verdict.

Evidence: C, seen in a real Core process or browser. M, reproduced by calling the module. For M rows, the first
stress run also settles whether the failure happens end to end.

| ID | Case | Verdict | Evidence | Code |
| --- | --- | --- | --- | --- |
| K1 | 4,000 newlines, one word, then a new text part | `STALL`, `AMPLIFY` | C | `surface/bridge/bus-agent-runner/agent-event-projector.ts:16` |
| K2 | 1 MiB reply with no blank line, 24-character deltas | `STALL`, `MEMORY` | C | `surface/native/output.ts:129` |
| K3 | 2, 4, and 8 MiB replies with 8 KiB paragraphs | `GROWTH` | C | `surface/native/store.ts:378` |
| K4 | 64 KiB of reasoning over 60 s | `AMPLIFY` | C | `surface/bridge/bus-agent-runner/agent-event-projector.ts:147` |
| K5 | 32 KB formatted list to Discord | `STALL` | C | `surface/discord/output/markdown-index.ts:395` |
| K6 | 12 Discord messages in one burst | `LOSS` | C | `surface/discord/discord-request-router/publish.ts:391` |
| K7 | Tool output that starts with `data:` and has a comma, then a reply in that chain | `POISON`, `STUCK` | C | `packages/event-bus/lilac-spec.ts:96` |
| K8 | 1,000 lines with one `authorization:` header | `LOSS` | M | `tools/bash-safety/format.ts:52` |
| K9 | Grep for a sentinel in an 11 MB file | `LOSS` | M | `packages/fs/src/search-backend.ts:806` |
| K10 | Six parallel 20 MB results | `LOSS` | M | `packages/tool-results/src/blob-tool-result-artifact-store.ts:738` |
| K11 | 60 MB job that ends with an error line | `LOSS` | M | `jobs/job-service.ts:829` |
| K12 | 128 KB of blank lines from MCP | `STALL` | M | `tools/bash-safety/format.ts:52` and `packages/tool-results/src/tool-result-output-normalizer.ts:102` |
| K13 | One 1 MB image and 10 tool steps | `STALL` | C | `surface/bridge/bus-agent-runner.ts:7312` |
| K14 | Eight 36 KB CJK results at a 60,000-token limit | `POISON` | C | `packages/agent/auto-compaction.ts:705` |
| K15 | 400 error whose text contains `5242880` | `REPEAT` | C | `packages/agent/transient-model-retry.ts:14` |
| K16 | `maxRequests` of 20, 20 native turns, one Discord turn | `LOSS` | C | `transcript/transcript-store.ts:5855` |
| K17 | Thread with 1,000 linked turns, then one maintenance cycle | `STALL` | C | `surface/native/runtime.ts:571` |
| K18 | DM answer of `\n\n`, then reload | `EXIT`, `POISON`, `STUCK`, `BLEED` | C | `surface/native/store.ts:1036` |
| K19 | Attachment name of 513 characters, then restart | `STUCK`, `DEADLETTER`, `POISON` | C | `surface/native/output-projection.ts:331` |
| K20 | SIGKILL during request publication | `POISON` | C | `surface/bridge/request-delivery/coordinator.ts:191` |
| K21 | SIGTERM during a 16 MiB reply without blank lines | `SHUTDOWN` | C | `runtime/process-handlers.ts:61` |
| K22 | Four 5xx responses to one Discord edit | `LOSS` | C | `surface/bridge/subscribe-from-bus.ts:207` |
| K23 | 403 on the second comment of a long GitHub answer | `LOSS` | C | `surface/github/output/github-output-stream.ts:88` |
| K24 | Subagent provider error of 20,000 characters | `STUCK` | C | `workflow/workflow-engine.ts:1857` |
| K25 | Three workflow runs of 64 agents | `FAILED` | C | `packages/event-bus/redis-connection-pool.ts:338` |
| K26 | 32 agents after 1,000, 2,000, and 4,000 old requests | `GROWTH`, history axis | C | `workflow/workflow-engine.ts:2300` |
| K27 | 800-turn native thread active during Discord messages | `LOSS` | C | `surface/store/discord-search-store.ts:346` |
| K28 | Summaries on, a quiet seeded thread, and a summary reply with no text and finish reason `length` | `EXIT`, `POISON` | C | `conversation/thread-service.ts:1779` |
| K29 | SIGKILL during a durable upload | `LEAK` | C | `packages/blob-storage/src/local-backend.ts:634` |
| K30 | Two 500 MiB objects to a throttled S3 server | `MEMORY`, `EXIT` | C | `packages/blob-storage/src/s3-backend.ts:197` |
| K31 | 220 KB reply streaming in the browser | `STALL` | C | `apps/web/src/components/Markdown.tsx` |
| K32 | Reopen a running turn with more than 128 messages | `AMPLIFY` | C | `packages/client/src/thread-store.ts:532` |

Paths without an `apps/` or `packages/` prefix are under `apps/core/src/`.

## Steps

Each step ends with a working command and leaves no containers, processes, or files outside the cache directory.

1. **Vertical slice.** Launcher, sampler, payloads, audit, ladder, the known list, and the paced model. Lane `reply`
   on native only. Done when K1 to K4 appear and ten control runs in a row are clean. **Done.** K1 to K4 appeared in
   each of ten smoke runs, and the control cases were clean in all of them. Wire bytes are not measured yet.
2. **State and faults.** Seeder, restart audit, kill points, slow Redis, full disk. Done when K16 to K21 appear.
   **Done.** K16 and K20 appear with Core at `a8d54598` and not on the current checkout, which has their fixes. K17,
   K18, K19, and K21 appear on both. The lanes also found three failures that the inventory had not. A crash, a normal
   stop, or a broken Redis connection while an output event is in flight leaves a paragraph out of order. A crash
   during a tool call hides the call from the model. A full disk ends the process.
3. **Tools and history.** The MCP fixture, context limits, compaction. Done when K8 to K15 appear. **Done.** K8 appears
   with Core at `a8d54598` and not on the current checkout. K9 to K15 appear on both. New failures: a search right after
   a command misses what it wrote, a `read` of a named pipe never ends, and an image that a tool reads reaches
   OpenAI-compatible models as base64 text.
4. **External surfaces.** Fakes with real limits. Lanes `input` and `surfaces`. Done when K5 to K7, K22, and K23
   appear, and existing e2e scenarios pass with the new fake limits on, or each failure is recorded.
5. **Fan-out, memory, and storage.** Workflow helper, throttled S3. Done when K24 to K30 appear. **Done**, without the
   embeddings route. K24 appears with Core at `a8d54598` and not on the current checkout. K25 to K30 appear on both. New
   failures: a small message waits up to 30 s while 30 threads stream, large concurrent prompts end a workflow, a search
   with a null character ends search until a restart, and the first discovery over a large history blocks Core.
6. **Clients.** Done when K31 and K32 appear. **Done** for the browser. Both appear on both revisions. A scroll back to
   the first message fails only at `a8d54598`. New failures: a page that opens while any thread streams loads everything
   again in a loop, and one failed write in the browser deletes every draft.
7. **Round trip and random.** Done when a seed reproduces its case exactly, 500 random cases finish unattended, and
   every row of the boundary map has a case on each side of its limit or a stated reason for having none.

When the last step ships, this file is deleted. By then `boundaries.ts` holds the boundary map and `known.ts` holds the
failures that remain.

A calibration row that does not reproduce end to end is moved out of the table with the evidence.

Tiers, set by the script: `smoke` uses sizes just around each limit and small ladders, `full` uses the
sizes above. On the development machine, all lanes take about 9 minutes in `smoke` with four at a time. `full` takes
about 25 with two at a time, because more of them keep the disk so busy that turns take over a minute. Limited to 4
cores and without `perf`, three `smoke` runs of step 1 took 57 to 91 s and passed.

## Starting bounds

Step 1 adjusts these from the control runs.

| Bound | Start | Reason |
| --- | --- | --- |
| Longest stall | 1.5 s | Core's own Redis health check fails at 1 s. Time in which the main thread waits for the disk does not count, because a disk that others use caused gaps of 13 s |
| Growth on the payload axis | At most 2.6 times per doubling, once above 5 billion instructions or 32 MiB written | Linear work is 2, quadratic is 4 |
| Growth on the history axis | At most 1.3 times per doubling for a small turn, 2.6 for a start | A small turn should not depend on unrelated history |
| Peak RSS, text | Baseline, 512 MiB, and 8 times the payload | Control peaked at 400 MiB, a 1 MiB reply at 4.3 GiB |
| Peak RSS, files and blobs | Baseline and 128 MiB at any size | These paths are meant to stream |
| Bytes stored or sent | 256 KiB and 20 times the payload in Redis, SQLite, and on the wire | Text measured 11 times in Redis, reasoning 276 times |
| Shutdown | 5 s and exit code 0 | The product's own deadline |
| Restart | Ready on the first start, within 10 s with no seeded state | The prototype was ready in 3 s |
| Restart, old state | Within 20 s | The `start_period` in `compose.yaml` |
| Restart after a crash | Within 45 s | Core waits up to 30 s for the claim of the process that died |
| Idle after a turn | Within 90 s | An event whose reader is gone waits for its 60 s lease |
| Canary latency | 2 times its value before the case, or 2 s if larger | Sessions should not affect each other |

## Open decisions

1. **Intended or not?** The audit needs an answer for each before step 4. The model sees only the last 8 messages of a
   Discord burst. A GitHub command is cut at 4,000 characters and the user is not told. A second `/lilac` comment
   suppresses the first answer, which a test pins. Mentions sent while Core is down never run. Native tool detail is cut
   without a marker. Recommendation: treat the first, second, and last as bugs, and accept the other two.
2. **CI.** Whether and when the harness runs in CI.
