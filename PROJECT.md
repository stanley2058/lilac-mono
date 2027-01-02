# Lilac Architecture And Ownership Guide

This is the map of the Lilac monorepo: terms, ownership, trust boundaries, persistence, and where to
make changes. The code is authoritative: production source, wire schemas, persisted codecs,
`scripts/architecture/manifest.ts`, and root `package.json` scripts. Do not add behavior here that a
reader can learn from the owning module.

- Install and use: `README.md`, `docs/installation.md`, `docs/docker-deployment.md`
- Development commands and checks: `DEVELOPMENT.md`
- Configuration: `docs/core-config.md`, upgrades in `docs/core-config-migrations.md`
- Stored data, wire, and protocol transitions: `MIGRATIONS.md`
- Architecture gate and registrations: `scripts/architecture/README.md`
- Active plans: `plan/README.md`. A plan describes intended work until its code ships.
- Subsystems: `docs/native-surface.md`, `docs/computer-use.md`, `docs/claude-code.md`,
  `docs/heartbeat.md`, `docs/skill-authoring.md`, `PLUGIN_AUTHORING.md`

`ref/` is read-only upstream reference material.

## Request flow

Core (`apps/core`) is the Redis-backed runtime that serves every surface.

1. Authenticated Discord ingress publishes normalized adapter events to the typed bus. Verified GitHub webhooks can create request messages directly, and native input enters request delivery without the router.
2. The Discord router turns eligible events into `cmd.request.message` commands. A request is the unit of agent work; `prompt`, `steer`, `followUp`, and `interrupt` describe how it enters a session's active work.
3. The request-delivery store durably accepts each prompt or control. The bus agent runner serializes accepted work per session, checkpoints every active primary or subagent run in the agent-run WAL, publishes request lifecycle events, and streams output on `out.req.<request_id>`.
4. A registered surface relay consumes the request output stream and renders it to Discord or GitHub. The answer store of request delivery keeps which run writes the answer, the messages it has on the surface, where a steer moved it, and whether the surface shows its end. The relay durably links each created output message to its request. A request starts and ends once, and only a crash recovery resumes it, which publishes `running` again. After a crash the relay goes on with the stored messages, and at start it finishes every answer whose end the surface may not show, so the surface converges to the stored end once. When Redis has lost the last output of a request that has ended, the relay takes the final text from the transcript and leaves the files that the surface shows. The transcript of a failed run has only the end of its answer, so the relay adds nothing when the surface shows that end, and otherwise says that the rest is lost. When the surface shows more of an ended answer than the output that is left, the relay repeats none of that output, because the surface can be the only place that has the answer. A Discord input that its request did not take joins the request that is open in the session by then, or becomes a new one: the runner hands it to the router in process, and one transaction in the request-delivery store prepares the new delivery and ends the old one. A Discord message whose creation had an unknown result is found by its nonce for about five minutes. After that, and when an earlier relay can have posted an answer without a record of it, the output reads the newest messages of the channel once. It keeps its own message with the same text, files and reply target instead of posting it again, and finds its live message by the Cancel button and its final reply by the text. The record of a message goes only when Core has looked for the message and it is final, deleted or not there. The notice that an answer could not be posted is recorded and found in the same way, by its nonce and by its text. GitHub finds a comment by its text. It has neither for that notice. The Discord output deletes a posted message only when another one has replaced it, or when the run has decided not to answer. When a run that the store could not number had ended, its final text is in the request output stream, and the output of the repeated run finds the answer by it. A message of a repeated run that said something else can stay beside the answer when neither the store, the transcript nor that stream has it.
5. The durable workflow engine uses the same request-delivery and agent-runner path for child-agent operations. Workflow journals, triggers, waits, receipts, and progress remain owned by the workflow engine.

`packages/event-bus/lilac-spec.ts` is the event catalog. `request_id`, `session_id`, and `request_client` are the correlation headers.

## Workspace Ownership

The fail-closed workspace inventory is `ACTIVE_WORKSPACES` in `scripts/architecture/manifest.ts`. Every current workspace has an explicit owner:

### Applications

- `apps/computer-use-gateway`: optional authenticated MCP desktop gateway, Docker lifecycle, and session/port SQLite bookkeeping.
- `apps/core`: Core composition and process lifetime: the runtime root, the bus agent runner and relays, plugin exposure, the Level 2 tool server, and heartbeat. It composes the packages below.
- `apps/installer`: standalone setup CLI, provider and Discord onboarding, configuration updates, and published-image Compose deployment. See `docs/installation.md` for installation and release operations.
- `apps/remote-runner`: the Rust `lilac-remote` binary that runs commands and file operations for Core, on its own host and on SSH hosts, and the TypeScript client for it.
- `apps/tui`: OpenTUI/Solid container-local operator console with temporary conversations and plaintext presentation. It reuses `packages/client`; Core owns execution and server history.
- `apps/tool-bridge`: the native `tools` launcher, its resident Bun HTTP client, and the reduced dev-mode Core tool server entry.
- `apps/web`: React/Vite native chat UI. Core serves its built assets from the native gateway.

### Packages

- `packages/agent`: provider-neutral execution policy, input ownership, canonical history/checkpoints,
  authorized host tool execution, and AI SDK and native OpenAI Responses adapters.
- `packages/bash-safety`: static Bash analysis and accidental-damage policy. It is a guardrail, not isolation.
- `packages/blob-storage`: the adapter-neutral Core managed-blob seam, strict handle/reference codecs,
  supervised uploads, verified reads, expiry, maintenance, and local and S3-compatible adapters.
- `packages/claude-code-bridge`: Claude agent adapter, runtime integration, in-process MCP tool bridge,
  native input delivery, attempt settlement, and continuation metadata.
- `packages/client-protocol`: versioned native display/replay schemas and typed oRPC contracts.
- `packages/client`: framework-independent native socket, replay, receipt and cache coordination.
- `packages/coding-tools`: shared coding-tool schemas and implementations, patch/edit behavior, and instruction discovery.
- `packages/computer-use-runner`: pinned CUA desktop image, Chromium seccomp profile, persistent Python runtime, and runner checks.
- `packages/conversation-memory`: indexing, summaries, embeddings, search, automatic recall, and discovery over Discord and native conversations, with their SQLite workers.
- `packages/discord-store`: Discord message cache, search store, and relay records, with the text, embed, and attachment projections that read them.
- `packages/event-bus`: event catalog, codecs, typed bus, delivery policy, dead letters, and Redis Streams transport.
- `packages/execution`: Core's Bash, file, patch, and background-job tools, and the deployment of the runner to SSH hosts.
- `packages/fs`: `FileSystem`, which sends file operations to a runner and remembers which version of a file was read.
- `packages/mcp`: MCP configuration, credentials, OAuth, the client registry, and result validation.
- `packages/native-store`: native SQLite state, its codecs, access rules, search, and upload staging.
- `packages/plugin-runtime`: generic Level 1/Level 2 plugin capability contracts, discovery, loading, lifecycle, and reload management.
- `packages/request-delivery`: durable request admission, the agent-run WAL, image checkpoints, and questions.
- `packages/surface-contracts`: surface refs, protocols, adapter and runtime-descriptor contracts, request IDs, and the question domain. Every surface depends on it.
- `packages/surface-discord`: Discord gateway, router, request composition, thread control, and rendering.
- `packages/surface-github`: GitHub authentication, webhook server, adapter, and output.
- `packages/surface-native`: native runtime, gateway, auth, RPC, output projection, resources, and built-in web themes in `builtin-themes`.
- `packages/tool-results`: bounded model-view output, media projection, and encrypted transient artifact storage.
- `packages/transcript`: agent transcripts, continuation bindings, and Core resources in `src/resource`.
- `packages/utils`: shared Core configuration, environment, model/provider resolution, prompt workspace, skills parsing/discovery, OAuth helpers, logging, and common utilities.
- `packages/web-tools`: web search providers, page acquisition, and page parsing.
- `packages/workflow`: workflow definitions, engine, store, waits, triggers, and progress, and the schedules of the `schedule` tool. `native/workflow-parser` is the Rust library that parses workflow scripts.

## Core Surfaces

Three concepts must remain distinct:

- The event bus `AdapterPlatform` is a compatibility wire enum and includes values that Core does not implement.
- `BUILTIN_SURFACE_PROTOCOLS` in `packages/surface-contracts/src/builtin-surface-protocols.ts` is the exhaustive static catalog for the closed `SessionRef`/`MsgRef` platforms, currently Discord, GitHub and native. It owns protocol-specific ref construction, request-ID interpretation, and tool target projection. Catalog membership does not enable a surface or grant trust.
- `SurfaceRuntimeRegistry` in `packages/surface-contracts/src/runtime-descriptor.ts` contains the executable descriptors installed in one Core process. A descriptor explicitly contributes an adapter and optional adapter ingress, request ingress, relay, workflow-progress, question, thread-control, and health ports. Resolution is exact; it is not inferred from the wire enum or static catalog.

The registry binds one produced-ref-guarded adapter facade and passes that facade to descriptor ports. Caller refs and adapter-produced refs are checked before shared publication, persistence, or workflow progress. Workflow progress additionally gates exact target, binding, and ref correlation and persists permanent-versus-retryable operation policy. The registry is internal composition, not a dynamic surface plugin API.

Trust starts at authenticated Discord or native ingress, or at verified GitHub webhook ingress. A `SurfacePrincipal` is created only from correlated normalized identity carried through the trusted request path. Catalog membership, descriptor registration, a request header, or a claimed platform cannot create authority. Conflicting or missing correlation falls back to restricted behavior.

- **Discord** owns gateway ingress, allowlists, the mention/active router, the local message cache and search, and rendering. `discord-allowlist.ts` holds the allowlist rule: a channel is allowed by its own id, its server, or, for a thread, its parent channel. Conversation-memory search repeats that rule in SQL, so change both.
- **GitHub** owns webhook verification, trigger parsing, API authentication, acknowledgements, pagination, and rendering.
- **Conversation memory** (`packages/conversation-memory`) owns indexing, summaries, embeddings, search, and automatic recall for Discord and native. Agent memory reads cover all retained native threads and allowlisted Discord threads; native UI permissions do not restrict them. Partial Discord history reads never imply that omitted messages were deleted.

### Native surface

`packages/surface-native` runs inside Core. `packages/native-store` owns native SQLite state, `execution.ts` bridges accepted input to request delivery, and `runtime.ts` composes auth, resources, search, output projection, and the HTTP/WebSocket gateway. Web and TUI share `packages/client`. See `docs/native-surface.md` for behavior and settings.

Invariants:

- Input receipts and upload readiness commit before request delivery admits execution. The native surface has no second execution queue.
- Starter authority and history generation are rechecked at admission. Each user's permanent DM is readable only by that user.
- Each primary transcript row holds one turn. `execution.ts` rebuilds model context by joining rows from the newest full row, which is a compaction checkpoint or a row from before turn rows.
- Output uses the nonexpiring `evt.native.output` topic. Projection and deduplication receipts commit before bus acknowledgement, and a WAL checkpoint waits for the output it covers.
- Rewind fences the output of the turns that it discards, waits for the runner to cancel, and finishes its persisted mutation before new work is admitted. Startup resumes unfinished mutations before recovering requests.
- A question reply and the acceptance of its input commit together.
- Surface-tool sends default to `triggerRun=false`. They are stored in request groups and delivered atomically in first-group order once the destination is idle.
- Subagent streams reuse the thread replay and display path, stay out of the sidebar, and inherit read access through verified workflow ancestry.
- `waitingOn` and `hasActiveWorkflow` live only in memory. Runners report waits again and the workflow store reseeds active runs at startup.
- In the web timeline, `useTimelineScroll` owns follow-the-bottom and saved positions, and `useReadingAnchor` keeps the reading line still while rows above it change height.

### Computer use

The optional gateway exposes MCP `provision`, `execute`, and `terminate`. It owns one ephemeral runner per session, serializes that runner's operations, and keeps lifecycle metadata in its own SQLite database. Core sends a domain-separated SHA-256 digest of the trusted session ID in `x-lilac-session-hash`; configured headers cannot override it. Startup keeps only unexpired ready records that match usable owned containers and never respawns a lost desktop. Cancelled or uncertain execution removes the desktop before another call can run. Runners receive neither the Docker socket nor the bearer secret. The native viewer goes through Core, which checks thread edit authority. See `docs/computer-use.md`.

## Event Delivery

The typed API wraps Redis Streams and decodes complete envelopes through the event codec registry before handlers run.

- `work` is a managed durable consumer group with competing consumers.
- `fanout` is a managed durable consumer group per `subscriptionId`; each distinct subscription receives every event.
- `tail` is a non-durable read without a consumer group and may start at the beginning, now, or a cursor.

Every handler returns `Result<void, TaggedError>` and supplies an explicit delivery policy: `commit`, `retry`, `park-pending`, `dead-letter`, or `stop`. Parked work stays in the pending-entry list and is excluded from automatic reclamation. Contract-invalid data is dead-lettered. Throws, malformed Results, and Panics are defects for the registered fatal boundary.

- Delivery is at least once. A handler with external effects owns its idempotency.
- Native output uses an `ordered` subscription because its projection appends. Groups whose entries are independent do not, so one entry cannot hold up the rest.
- Durable consumers need a stable `subscriptionId`. A new group starts at the current stream end; `startFrom: "beginning"` applies only when the group is first created. The Discord router, the runner, and the relay of cancels start at the beginning, because Core publishes before they subscribe.
- A subscription outlives every temporary failure of Redis. The bus repeats the failed command itself, with its place in the stream and its lease, and tells `onInterruption`. It creates a lost durable group again from the beginning of the stream. It also outlives a dead letter that cannot be stored yet, because the blob store or the settlement of the request fails: that entry stays and comes back after its lease. So a subscription that ends unasked has a defect, and its consumer reports that as fatal.
- A publication outlives them too. `repeatPublications` sends an event again until Redis takes it, in the order of its topic, so a producer needs no retry of its own. When Core stops, this ends before the producers have to, and a run that could not publish stays accepted for the next start. The workflow engine repeats its own publications, because they end with their run.
- Publication takes a finite Redis fencing claim before its final durable-state reread, so an expired or superseded producer cannot append a request.
- `requestDeliveryId` is a UUID admission identity, separate from the free-form `request_id`. `packages/event-bus/request-delivery-id.ts` derives stable UUIDs from producer identities, such as the GitHub delivery header plus the operation name.
- The card of a workflow run or question is due in the transaction that changes the run or question, and stays due until the surface shows the stored state. A create carries a `cardKey`, so a repeated one returns the first message where the surface supports that. A button is accepted by its token, user, and channel, on any copy of the card.
- Workflow cancellation keeps its original outbox key for ownership and deletion and converts it to a UUID only at publication. A failed publication keeps the intent.

## Tools, Plugins, And Skills

### Level 1: Agent-Local Tools

Level 1 tools are model-callable AI SDK tools assembled for each run. `packages/coding-tools`, `packages/fs`, `packages/bash-safety`, and `packages/tool-results` own portable behavior. Core's Bash, file, and job tools live in `packages/execution`, and its context, subagent, and orchestration tools in `apps/core/src/tools`. `apps/core/src/plugins/builtin` declares exposure, and `apps/core/src/plugins/manager.ts` applies model, profile, safety, and request context.

Native Bash runs with the Core service user's authority. Static Bash checks, denied paths, redaction, `network`, and `workspaceWrites` are guardrails, not security boundaries. Use restricted execution or OS isolation when same-user files, secrets, or network access must be unavailable.

Native Bash, its jobs, and file tools run through `apps/remote-runner`. Restricted Bash runs inside Core. Core talks to `lilac-remote serve` sessions over stdin and stdout. On its own host, file operations share one session and each command has its own, so that losing a runner ends nothing else. A remote host has one session for everything, through `ssh`, after Core uploaded the matching binary by content hash (`packages/execution/src/ssh/remote-runner-deploy.ts`). `apps/remote-runner/src/frame.rs` defines the frames. Several Core deployments can use one host, because each has its own session.

Each command has a supervisor process, so a lost session ends its unfinished commands and nothing else. What a finished command leaves behind is up to its caller: Bash lets it run, and a job stops its process group. On macOS, which has no subreaper, a process that leaves its process group can outlive its command. For an edit with a regular expression, the runner sends the text to Core, whose JavaScript engine finds the matches. `apps/remote-runner/client/connection.ts` decides what Core repeats after a lost connection. An SSH host keeps its own environment and gets only the non-secret `LILAC_*` values of the request and the requested secret files that the command names. Hosts other than Linux and macOS on x86_64 or aarch64 are not supported.

### Background jobs

`packages/execution/src/jobs` runs Bash commands that outlive a tool call. `bash` starts them through `background` or hands over a slow foreground command, and `job` lists, reads, and stops them. A profile that allows `bash` gets both.

- `await` jobs keep their request open. `service` jobs let it finish and can wake an idle session, so only native and Discord requests get them. GitHub, heartbeat, and restricted runs get `await` only.
- `background-jobs.db` keys jobs by request and tool call, so a replayed launch returns the existing job. It never stores tokens or environment.
- A job's end is a stored event that the runner appends at a turn boundary or run start. It counts as read, like the report of a subagent, only once a model has answered it and the conversation that contains it is stored in a checkpoint or with the end of the request. While the request of an `await` job is unfinished, no other request hears of that job. A Discord wake replies to the first job's message that still exists. If none does, it replies to nothing.
- A service job's Lilac `tools` calls stop working when its request ends, because request capabilities expire with it.
- A launch that crashes before recording its PID may leave an orphan.

### Schedules

`packages/workflow/src/schedules` owns schedules: the `schedule` tool runs the agent again in the conversation where it created one, or in the heartbeat, with a note that it keeps between runs. Workflow triggers are separate: they start workflow runs. A due run never waits for its conversation: it steers the request that is at work, or starts one. Runs reach a conversation as job wakes (`deliverJobWake`, `publishJobWake`), which `apps/core/src/runtime/schedule-port.ts` connects. `packages/surface-native/src/schedules.ts` decides who sees a schedule in the web app.

One-time reminders run until the earlier of explicit expiry and seven days after the original due time. A separate expiry notification does not run the original instruction. A recurring schedule catches up at most once per missed interval and keeps its original cadence. Heartbeat discovery skips missed wakes. A reminder addressed to the heartbeat keeps the schedule's deadlines. Retry budgets include time offline.

### Context and orchestration

`context` finds and reads conversations, subagents, and workflow runs and changes nothing. `orchestrate` sends to, interrupts, and creates them. `apps/core/src/tools/agent-targets.ts` holds their shared identity and authorization checks, and `packages/surface-contracts/src/thread-ref.ts` parses the refs that both use: `native:<threadId>`, `discord:<channelId>[:<messageId>]`, and `wfrun:…`, each with an optional `#<item id>`.

Read authority:

- Trusted native, Discord, and heartbeat runs, and their subagents whose profile includes `context`, read what conversation memory covers.
- `view: activity`, which adds tool calls, needs the caller's own access: native read access, a linked Discord account, or a relay.
- A restricted run reads only its own conversation and cannot `list`.
- Subagent reads are limited to the caller's root conversation or user, and workflow reads to the caller's project.
- Outside native runs, a resource URI is enough to open a file. A read through memory alone therefore shows file names and types without URIs.

Write authority:

- Only the session that launched a child may send to or interrupt it. Only primary runs act on threads.
- A child request may run only under its dispatch authority. The runner never requeues a workflow request's leftover steers as a new prompt. A missed `auto` steer becomes a follow-up built from the child's durable records. While the workflow store refuses that, the steer stays accepted and is tried again, also after a restart.
- A subagent runs for as long as the stored request of its parent does. The live-parent bridge cancels it once that request has ended, and never because the parent's run is not registered.
- A message to a subagent whose run ends before it reads the message starts a follow-up run, also at the limit of active runs. If that run cannot start, the sender gets a failed report with the message.
- An explicit model, reasoning, or options change never steers; it waits for the current run.
- An interrupt names an exact run, so an old id cannot stop a newer follow-up.
- A native send acts as the run's authenticated user. A Discord send needs a native user with a linked Discord account.

A Discord send posts a relay message. `discord_relay_messages` records it under its nonce before the send, because the gateway can deliver the message before the send returns its id. Only a bot message with such a row is a relay, and it is admitted as the linked user. The router routes it from that record rather than its text.

Agents may set provider options on `subagent_delegate`, `orchestrate send`, and workflow `agent()`. `packages/utils/model-provider-agent-option-schema.ts` hides the keys that Core owns. The options apply to the head model only, so a fallback model runs with its own.

### Level 2: Core Tool Server

Level 2 is the Elysia service in `apps/core/src/tool-server`, called through the `tools` CLI in `apps/tool-bridge`. The same plugin manager owns both levels. External plugins are trusted process code under `${DATA_DIR}/plugins`.

- A reload publishes a new plugin generation at once. The old one is destroyed after its last holder releases it, so a run may reload plugins while it uses them.
- Callables settle with `better-result` Results. Expected failures use `ServerToolFailure`, raw returns are invalid, and throws are defects. A report that contains negative findings is still a success.
- Request capabilities bind context, cwd, profile, callable authority, and expiry. They are not public HTTP authentication.
- `generate.image` executes caller-written JavaScript with Core's environment. It is trusted native execution and is unavailable to restricted sessions.
- Core owns MCP clients process-wide. MCP tools join a run only through the plugin manager and profile policy.

Ingress resources use opaque `resource://r1_…` URIs, resolved by `packages/transcript/src/resource`. Transient tool results use `resource://t1_…`, owned by `packages/tool-results`, and create no retained rows or transcript references. `resource.materialize` writes into the invoking CLI's cwd without overwriting files; restricted requests write only under their private `/tmp` mapping.

### Level 3: Skills

Skills are `SKILL.md` bundles loaded on demand. Discovery does not execute scripts. Parsing and discovery live in `packages/utils/skills.ts`. Plugins execute trusted code and add capabilities; skills add instructions to an already-authorized agent.

## Workflows

One workflow runtime, `lilac-workflow-js-v4`, lives in `packages/workflow`.

- Definitions are JavaScript files in `<project>/.lilac/workflows` or `${DATA_DIR}/workflows`. The request capability's authorized cwd selects the project; a later `cd` does not change it.
- A run is pinned to immutable source, input schema, resource policy, project, and runtime identity. Triggers pin that revision and later fire without another human review.
- Workflow programs orchestrate; permission profiles authorize. `agent()` requires a `profile`, which owns tools, plugins, Bash mode, writes, network, and delegation as it does for direct subagents.
- The program child is a `bun --smol` subprocess with deterministic-global lockdown and an NDJSON protocol. It is not a sandbox. The host owns cancellation and the idle, output, and protocol limits. There is no total wall-time limit.
- Journals, dispatch epochs, owner fencing, resolved-model identity, waits, triggers, cancellation, receipts, and progress are durable. Replay reuses operation identity rather than rerunning completed effects.
- Operation cancellation and its outbox intent commit together. Reconciliation takes over expired claims through the same atomic fence as startup recovery.
- Reply waits are limited to the originating Discord session and user.

Workflow SQLite state is authoritative for execution and recovery. Do not reintroduce historical approval envelopes, workflow-specific tool authority, worktree isolation, or old workflow schemas without an explicit product and migration decision. Read `MIGRATIONS.md` before changing this contract.

## Storage And Durability

Only one Core at a time uses a `DATA_DIR`, so what an earlier process claimed there is free at the next start.

`DATA_DIR` defaults to `data/` and groups several categories:

- Operator-managed configuration and extensions: Core/MCP config, prompt workspace, skills, plugins, custom commands, personal workflow definitions, web themes (`themes/`), and the default tool workspace.
- Secrets and credentials under `secret/`, and short-lived values from `request_secret` under `requested-secrets/`. Tool denylists and redaction reduce accidents, but same-user native code can bypass them; neither directory is an OS security boundary.
- SQLite state for Discord cache/search and conversation threads, discovery, agent transcripts and continuation bindings, workflows, durable request delivery, background jobs, schedules, and the agent-run WAL. The workflow database path may be selected separately by `SQLITE_URL`.
- Transient or rebuildable artifacts and caches, including bounded tool-result artifacts and filesystem-search caches.

### Managed blobs and resources

`packages/blob-storage` holds Core's opaque bytes behind a local or S3-compatible adapter. Databases, Redis messages, and dead-letter evidence keep only `BlobHandleV1` or `BlobRefV1` plus domain metadata. References reveal no adapter, path, bucket, or credential. Domains own retention, quota, encryption, and deletion. Only the Core composition root constructs and closes the store.

Workflow artifacts persist publication ownership before a staged upload becomes durable. See the [publication design](docs/architecture-blob-publication-design.md).

The transcript database owns resource metadata and retained references. Discord attachment IDs, signed CDN URLs, and blob object IDs never enter messages or model markers. An exact retained resource URI works as a capability; native access also requires current visibility of the origin thread. Text that merely contains a URI adds no retention. Maintenance deletes the cached blob before the unretained row, and a failed deletion leaves the row for retry.

Surface-message aliases survive surface deletion for transcript lookup and lineage. Recovery targets and coverage checks use live aliases only.

### Request delivery and recovery

`request-delivery.db` owns accepted work and the agent-run WAL. Accepted work is the recovery floor. The WAL holds replay-safe checkpoints, lineage, retained control outcomes, and run state. A background worker writes it, so model and tool work can run ahead of the latest durable checkpoint. A run whose stored progress cannot be decoded starts again from its accepted work, and no other run loses anything. A journal of another version is discarded as a whole. Core refuses to start while the journal stays unreadable. The same file records which Discord messages each request answers, so the router gives a message at most one request.

Startup, minute maintenance and a running process that wakes from suspension use the same recovery rules. A pending cancellation wins. A queued interactive prompt expires after 24 hours from the original input, falling back to the first durable record. A running turn gets 24 hours from its last confirmed progress. Failed attempts, restarts and redelivery do not renew either clock. Expiry ends the turn and its targeted controls, tells the user and releases the conversation. Independent prompts keep their own clocks. Workflow waits, schedules and deferred questions follow their own lifetimes.

Agent recovery is at least once. A crash can leave tool effects or message delivery uncertain. Preserve confirmed effects and check for them before repeating an action. The first affected model input includes what was interrupted, the last confirmed state and what to verify. Unread facts in the answer store survive until the affected conversation takes a model step. The next ordinary turn can carry a notice for ended work. A notice alone never starts a turn.

A finished answer can need delivery without further model work. Automatic repair stops 24 hours after delivery first needed repair. Keep the best visible text, files and reply links. A run becomes terminal when Core starts its terminal output write. When the result cannot be stored, the run publishes no end and keeps its accepted deliveries. A failed run releases input that the provider had not confirmed. Minute maintenance ends or resumes accepted work held by no queue, run or handler. A temporary read error leaves the request pending within its budget. A permanently unreadable request ends with a failure notice where the record or request ID identifies a user.

Delivery records stay for seven days after the request ends. Publication receipts stay for seven days from publication. Honor surviving evidence beyond that period. Losing a receipt never renews an instruction. Core keeps both during the first five minutes after startup or a pause while Redis can still deliver earlier events.

Redis Streams is separate durable bus state. Core takes an event for published once Redis has answered, so Redis has to sync each write to disk first: the Compose service runs with `--appendfsync always`. With the default of Redis, `everysec`, a power cut takes the messages and answers of about the last second, and nobody hears of it. Project workflow source and the tool workspace are user data, outside `DATA_DIR`.

### Model execution

`packages/agent/agent-executor.ts` owns logical runs, input IDs, canonical commits, and host authority. Adapters own model calls, transport, response chains, tool scheduling, and native controls. `apps/core/src/agent` selects adapters and supplies history, compaction, and lifecycle services. The bus runner keeps durable delivery, lineage, resource authority, and publication. Model fallback disposes the previous execution before constructing its replacement.

- Native OpenAI and Codex adapters run WebSocket execution. Other AI SDK paths use portable history and tool discovery.
- Codex steering and any conversation-bound or auto-compacting run deliver at turn boundaries. Native OpenAI steering is limited to `gpt-6-astra`.
- Native `tool_search` appends schema-bearing items instead of changing top-level declarations. Replay uses the original snapshots, while current local authority still decides whether a call can run.
- Auto transport may fall back to SSE only before submission, or after a 1009 close with no message received. Any other loss after submission retires and reconciles the attempt.
- Sockets, continuations, and steering state are process-local. Accepted controls and checkpoints are the recovery floor.
- `LILAC_LLM_WIRE_DEBUG` traces carry payloads. Operational logs must not.

Claude native authentication, configuration, and transcripts live outside Core stores. Lilac persists only its own bindings and attempt metadata. See `docs/claude-code.md`.

Persisted formats are trust boundaries. Reads do not silently rewrite data, and SQLite transitions that pair domain changes with outbox records must stay atomic. Read `MIGRATIONS.md` and `scripts/architecture/README.md` before changing any stored contract.

## Trust And Failure Boundaries

- External HTTP, Redis, SDK, MCP, SSH, filesystem, subprocess, and persistence values are decoded or projected at registered boundaries before entering domain code.
- Open protocol values are normalized into closed local unions with explicit fallbacks. Internal services should not carry domain-bearing `unknown`.
- Expected failures use domain-owned `Result` error unions, including terminal errors for fallible streams. Production code composes Results declaratively rather than reading their branch discriminants. A positive `isErr()` guard may settle only an immutable local. `Panic` is reserved for registered hard invariants and defects and must not be converted into an ordinary error.
- Object-form `Result.try` and `Result.tryPromise` are the intrinsic external-exception capture boundaries; their catch functions return closed data and never throw, reject, or signal a host. Production `TryStatement` syntax is forbidden. Framework signaling, rollback sentinels, compatibility output, and defect supervision remain allowed only at exact registrations in `scripts/architecture/manifest.ts`. Cleanup uses lexical disposal when its suppression semantics are valid, or explicit Result settlement when failure precedence matters. The manifest also registers event delivery, persisted codecs, SQLite transactions, and cross-workspace consumers.
- Presentation receives closed render-ready projections, not raw SDK/tool payloads or ad hoc parsers.
- Core's Level 2 server has no public authentication contract. It listens only on loopback and the Unix socket; keep it off public networks.
- Plugins, native tools, workflow agent processes, and other same-user processes are trusted code with service-user authority unless an explicit restricted or OS-isolated boundary says otherwise.

Run `bun run lint:architecture` for the architecture gate.

## Heartbeat

The heartbeat is one background session, `__heartbeat__`, that the user does not see. All its wakes come from `ScheduleService`. Its look for work (`heartbeat-discovery`) follows `surface.heartbeat` and the editable workflow in `prompts/HEARTBEAT.md`, runs only while other sessions are idle, and is in no schedule list. Its follow-ups are schedules that any trusted conversation or the heartbeat itself creates, and they run on time beside other work, or steer a wake that is already running.

Each wake goes on from the transcript of the last one. The newest row holds the whole history, so its save deletes the earlier rows of the session, and a compaction drops what it summarized. Messages that a wake sent belong to separate handoff transcripts, which keep answers to them working. `apps/core/src/heartbeat/heartbeat-wake-text.ts` tells each wake how the heartbeat works, because installed prompt files can be older. Core seeds missing files in `prompts/` and never overwrites existing ones. Cross-surface heartbeat access uses the configured native owner's thread access; other users' DMs stay private. To avoid following a matter twice, the heartbeat can also list, but not read or change, the schedules of that owner and of their linked Discord accounts. Heartbeat posts do not trigger destination runs. See `docs/heartbeat.md`.

## Runtime Lifecycle Invariants

`apps/core/src/runtime/create-core-runtime.ts` is the composition root, and `request-pipeline-start.ts` and `request-pipeline-stop.ts` next to it order its request pipeline. The exact ordering is an implementation detail; preserve these phases and invariants:

- **Prepare:** establish `DATA_DIR`, configuration, stores, artifact/MCP services, and the built-in surface runtime registry before exposing dependent work.
- **Admit safely:** install adapter-event and durable wait/action consumers before connecting producers that could emit matching events.
- **Expose output before execution:** connect and validate registered adapters, establish workflow projection and tool services, then start request ingress and relays before the agent runner can publish replies.
- **Recover accepted work:** start the agent runner paused, load agent-run journal heads, join them to accepted request deliveries, reconcile terminal heads, enqueue active checkpoints and original accepted work, then activate every recovered session queue. Startup repeats a failed read for some seconds, then fails.
- **Enable durable producers:** triggers, workflow execution, heartbeat, and background workers start only when the durable queues or consumers needed to avoid losing their work are available. Overall readiness waits for recovery and the remaining required services, and is withdrawn when critical subscriptions become unhealthy.
- **Drain before release:** stop request producers first, drain agent and relay work to a bounded deadline, then stop consumers and release surface, store, and bus resources. Adapters stay connected and publish what users write or cancel until the surfaces are released, and the next start reads that. A run interrupted at the drain deadline remains accepted and recovers from its WAL checkpoint or original work. Background jobs get their signal to end when the stop begins. `STOP_LEAVES_MS` divides the time of a stop; what a phase does not end in its share is left behind, so the databases always close. The process takes signals before it creates Core. A stop during the creation gives up the wait for Redis, and a stop during a start ends that start with the step that it is in. Break off local resource cache fills before closing the shared BlobStore. Surface lifecycle cleanup follows registry ownership and reverse-order release where required; cleanup is best-effort without hiding Panics.

## Where To Change Things

- Event names, payloads, routing, keys, or codecs: `packages/event-bus/lilac-spec.ts` and compatibility fixtures; delivery behavior belongs in `event-delivery.ts`, `lilac-bus.ts`, and the transport.
- Core process composition or lifecycle: `apps/core/src/runtime/create-core-runtime.ts`, `compose-builtin-surface-runtimes.ts`, and `surface-runtime-lifecycle.ts`.
- Order in which the request pipeline starts, stops and is maintained: `apps/core/src/runtime/request-pipeline-start.ts`, `request-pipeline-stop.ts`, and `request-delivery-maintenance.ts`, which production and the simulator share.
- Recovery of accepted agent runs, at startup in `apps/core/src/runtime/agent-run-startup.ts` and once a minute in `unheld-agent-runs.ts`. Production and the simulator share both.
- Simulated clock, faults, service models, scenarios, and campaigns: `apps/core/tests/simulation`. Production code never imports it, and it adds no switches to production.
- Surface ref semantics versus executable participation: `packages/surface-contracts/src/builtin-surface-protocols.ts`, protocol modules, `runtime-descriptor.ts`, and the platform's runtime descriptor.
- Discord request admission and queue selection: `packages/surface-discord/src/discord-request-router.ts`.
- Core resource URI, origin, cache, classification, access, and materialization behavior:
  `packages/transcript/src/resource`; Discord origin refresh belongs in
  `packages/surface-discord/src/discord-resource-origin.ts`.
- Shared run/input/history policy: `packages/agent/agent-executor.ts`; provider execution:
  `packages/agent/adapters` and `packages/claude-code-bridge/claude-code-agent-adapter.ts`; Core adapter
  composition: `apps/core/src/agent`. Core bus/session policy stays in
  `apps/core/src/surface/bridge/bus-agent-runner.ts`.
- Portable coding tools: `packages/coding-tools`, `packages/fs`, `packages/bash-safety`, and `packages/tool-results`. Core host adapters belong in `packages/execution`.
- Core Level 1 or Level 2 exposure: `apps/core/src/plugins/builtin`, `apps/core/src/plugins/manager.ts`, and the implementation in `packages/execution`, `packages/web-tools`, `apps/core/src/tools`, or `apps/core/src/tool-server/tools`.
- Plugin contract, loading, or lifecycle: `packages/plugin-runtime` and `PLUGIN_AUTHORING.md`.
- Core HTTP tool serving, request capability, or health: `apps/core/src/tool-server/create-tool-server.ts`, `request-control-authority.ts`, and `health-state.ts`.
- Skills parsing and Core discovery: `packages/utils/skills.ts`; authoring guidance: `docs/skill-authoring.md`.
- Workflow definition, runtime, persistence, scheduling, waits, or progress: the corresponding owner in `packages/workflow`; Level 2 adaptation is `apps/core/src/tool-server/tools/programmatic-workflow.ts`.
- Core config/model/provider/prompt behavior: `packages/utils`; config version changes also require
  `docs/core-config-migrations.md`.
- Reading, validating, patching, and writing `DATA_DIR/{core,mcp}-config.yaml` for native settings
  and the `config.*` callables: `apps/core/src/runtime/config-files.ts`.
- Core managed opaque bytes, adapter behavior, handle/reference codecs, integrity, or expiry:
  `packages/blob-storage`; domain retention and ownership stay with the consuming package.
- Architecture boundary registration or a new workspace: `scripts/architecture/manifest.ts` and its focused tests; read `scripts/architecture/README.md` first.
