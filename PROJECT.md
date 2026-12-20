# Lilac Architecture And Ownership Guide

This is the durable map of the current Lilac monorepo: product boundaries, terminology, ownership, trust boundaries, persistence categories, and the best places to make changes. It intentionally omits route inventories, configuration field catalogs, startup call order, and implementation-plan history.

## Documentation Authority

Current behavior is authoritative in production source, wire schemas, persisted codecs, `scripts/architecture/manifest.ts`, and root `package.json` scripts. This guide summarizes those contracts; it does not replace them.

- `README.md` covers installation, personalization, everyday use, and documentation routing.
- `DEVELOPMENT.md` covers source setup, development commands, builds, and checks.
- `PROJECT.md` is the durable current-system and ownership guide.
- `AGENTS.md` defines repository-wide working constraints.
- `docs/core-config.md` explains schema-backed Core configuration documentation, and
  `docs/core-config-migrations.md` records manual version upgrades.
- `MIGRATIONS.md` records persisted-data, wire, and protocol transitions.
- `scripts/architecture/README.md` explains the permanent architecture gate and exact registrations.
- `plan/README.md` identifies active implementation plans. Plans describe intended work, not current behavior until the code ships.
- Component documentation owns operational detail. In particular, see
  `docs/core-config.md`, `docs/core-config-migrations.md`,
  `docs/claude-code.md`, `docs/skill-authoring.md`, `docs/docker-deployment.md`, and `PLUGIN_AUTHORING.md`.

`ref/` is vendored upstream reference material and is read-only unless a task explicitly says otherwise.

## Products And Stable Flows

### Core

Core is the Redis-backed multi-surface runtime in `apps/core`.

Current Core configuration uses schema-backed editor documentation described in
`docs/core-config.md`; manual version upgrades are in
`docs/core-config-migrations.md`.

1. Authenticated Discord gateway ingress publishes normalized adapter events to the typed bus. Verified GitHub webhooks can create request messages directly.
2. The Discord router converts eligible adapter events into `cmd.request.message` commands. Visible Discord attachments become structured `resource://` parts before publication. A request is the unit of agent work; `prompt`, `steer`, `followUp`, and `interrupt` describe admission into a session's active work.
3. The request-delivery store durably accepts each prompt or control. The bus agent runner serializes accepted work per session, checkpoints every active primary or subagent run in the agent-run WAL, publishes request lifecycle events, and streams output on `out.req.<request_id>`.
4. A registered surface relay consumes the request output stream and renders it to Discord or GitHub. Relay state is live and process-local. The relay durably links each created output message. A recovered Discord run edits the latest linked message when it still exists and remains editable, otherwise it publishes a fresh continuation. Stale partial output or duplicate terminal output is still possible after a crash.
5. The durable workflow engine uses the same request-delivery and agent-runner path for child-agent operations. Workflow journals, triggers, waits, receipts, and progress remain owned by the workflow engine.

`packages/event-bus/lilac-spec.ts` is the canonical event catalog and payload schema. `request_id`, `session_id`, and `request_client` are the correlation headers; request and output contracts require a request ID where specified by that catalog.

### Computer use

The optional computer-use gateway exposes HTTP MCP `provision`, `execute`, and `terminate` tools.
Core binds each tool invocation to its trusted canonical session ID and sends a domain-separated
SHA-256 digest in `x-lilac-session-hash`. Discovery omits that header; shared clients keep call context
isolated and preserve bearer/OAuth headers. Configured routing headers cannot override it.

The gateway owns one ephemeral runner per session, serializes its operations, publishes a noVNC port,
and persists lifecycle metadata in a separate SQLite database. Startup retains only the intersection
of unexpired ready records and matching usable owned containers; it never respawns missing desktops.
Python variables survive calls and gateway reconnects while the runtime remains alive. Cancellation or
uncertain execution removes the desktop before another call can execute. The gateway does not call a
model. Runners receive neither its Docker socket nor bearer secret.

See [computer-use deployment and operation](docs/computer-use.md) for image builds, optional Compose,
limits, agent instructions, verification, and deferred work. The default Core deployment is unchanged.

Native web serves a bundled noVNC viewer from Core and uses a separate authenticated binary WebSocket
lane. Core checks thread edit authority and forwards to the configured gateway with its credentials
and canonical session hash. The gateway binds the connection to the current desktop generation and
uses Docker exec to relay runner-loopback VNC. Native viewing needs no browser access to runner ports
or per-desktop DNS/TLS routing. Direct provision links retain their existing published-port contract.

## Workspace Ownership

The fail-closed workspace inventory is `ACTIVE_WORKSPACES` in `scripts/architecture/manifest.ts`. Every current workspace has an explicit owner:

### Applications

- `apps/computer-use-gateway`: optional authenticated MCP desktop gateway, Docker lifecycle, and session/port SQLite bookkeeping.
- `apps/core`: Core composition, surfaces, routing, tool adapters/server, workflows, recovery, and Core-owned persistence.
- `apps/installer`: standalone setup CLI, provider and Discord onboarding, configuration updates, and published-image Compose deployment. See `docs/installation.md` for installation and release operations.
- `apps/remote-runner`: the Rust `lilac-remote` binary Core uploads to SSH hosts, and the TypeScript module that locates its built targets.
- `apps/tui`: OpenTUI/Solid container-local operator console with temporary conversations and plaintext presentation. It reuses `packages/client`; Core owns execution and server history.
- `apps/tool-bridge`: the native `tools` launcher, its resident Bun HTTP client, and the reduced dev-mode Core tool server entry.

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
- `apps/web`: React/Vite native chat UI. Core serves its built assets from the native gateway.

Native surface ownership is in `apps/core/src/surface/native`: `store.ts` owns native SQLite state,
`execution.ts` bridges accepted input to existing request delivery, and `runtime.ts` composes auth,
resources, search, semantic output projection and the HTTP/WebSocket gateway. The surface uses
starter-owned authority and a separate user directory, with `lilac` as its service user. The web app
uses the shared client and a principal-scoped IndexedDB cache. See [native setup](docs/native-surface.md).

Native web and TUI share the deployment transport policy: Auto tries WebSocket and falls back to
HTTP RPC with SSE subscriptions after a failed upgrade or handshake deadline. Forced WebSocket and
HTTP+SSE modes are available under Deployment settings. Both reuse the same router and replay
checkpoints. Policy changes resync connected clients; the computer viewer retains its binary socket.

Native input receipts and upload readiness commit before the existing request-delivery coordinator
admits execution. Stable delivery identities bridge these stores; the native surface does not own a
second model-execution queue. Each human user also has one permanent native DM, with gap-based
context sessions and manual compaction through the shared agent engine. DM display history
is retained, and search/read authority remains restricted to its starter. Starter authority and history generation are rechecked at admission.
Each native primary transcript row holds one turn; `execution.ts` rebuilds a thread's model context by joining
the rows of its canonical turns from the selected start, beginning at the newest full row (a compaction checkpoint
or a row written before turn rows). See [native turn transcripts](MIGRATIONS.md#native-turn-transcripts).
Native surface-tool sends default to `triggerRun=false` and are persisted in request groups. The request
lifecycle bus closes groups; native thread activity gates atomic delivery in first-group order. The tool
returns a queued acknowledgment while messages remain absent from history. Explicit `triggerRun=true` sends retain their
existing cross-thread execution behavior. See [native deferred-send migration](MIGRATIONS.md#native-schema-4-deferred-surface-sends).

Semantic output uses the nonexpiring `evt.native.output` topic. Projection and deduplication receipts
commit before bus acknowledgement; WAL checkpoints wait for the output publication frontier they
cover. Rewind fences the discarded generation, waits for runner cancellation, reconciles canonical
transcript references and finishes its persisted mutation before admitting new work. Startup resumes
unfinished mutations before recovering native requests. See [native migrations](MIGRATIONS.md#native-output-recovery-frontier).

Native structured questions use a native question port with canonical display records in the native
store. Deferred calls remain pending across turn completion and restart. Ordinary native inputs carry
an optional question-reply reference; input acceptance and question resolution commit together.
`questions.pending` finds unanswered calls outside the loaded history window. The web uses the ordinary
composer for freeform answers and attachments. Explicit sync calls wait for a reply. Discord retains
its shared question service and live continuation. Deferred calls have no inactivity timeout; sync calls
retain the ten-minute timeout. TUI question controls are not implemented.

Native thread and subagent views subscribe through `streams.*` with a display target and replay
checkpoint. Both reuse the semantic output publisher, display projection, native replay tables,
client store, and web turn renderer. Child `agent-stream` records hold workflow identity and a
canonical parent request; they are excluded from the sidebar and inherit read access through verified
workflow ancestry. Completed legacy children are projected from retained transcripts on first open.

A parked run keeps `displayStatus: "working"`, so notifications still see one run end, and adds
`waitingOn`: `input` for the viewer who must answer a pending question, `other` for everyone else once
the runner reports that only a sync subagent, sync question, or deferred wait remains. `hasActiveWorkflow`
marks sidebar rows for runs that outlive the primary agent. Both signals live in memory: runners re-report
waits and the workflow store reseeds active runs at startup.

`workflows.list` backs the Workflows view: a board with one virtualized column per status group, and a
sidebar list of titles and statuses that selects a card on the board. It leaves out subagent runs, limits
participants to threads they can read, and shows runs with no native conversation only to the owner. Active,
failed, and done runs are separate queries, so columns page independently and polling never re-downloads
ended result text. Its optional `query` matches workflow names and backs the sidebar search in this view.
`workflows.get` reads one run by id with the same access rules. Workflow ids stay plain text in messages,
so the agent can use them directly, and the web renders them as chips with the run's title and status. A card's `source` holds its turn position, which opens the
thread at that card through the timeline's history jump, and the card's actions for viewers who can edit.

The web turn rail reads `threads.outline` in pages of 256 turns and `threads.outlinePreviews` for
up to 16 hovered turns. DM outlines group turns into context windows with the same gap rule as
session selection. A jump hydrates a deferred range with `aroundPosition`, which loads the target and
leaves deferred ranges on both sides.

`useTimelineScroll` places a thread before its first paint: at the bottom, or at the reading
position saved when the reader last left that thread above the bottom. Saved positions live in web
memory keyed by thread store, so a reload or store eviction opens at the bottom. The timeline follows
the bottom until wheel, touch, key, scrollbar, or focus input moves the reader up; other scrolls, such
as the composer revealing its caret, return to the bottom.

`useReadingAnchor` keeps the content at the reading line in place while rows above it change height or
a deferred range fills in. Rows within 1.5 viewports of the screen stay mounted so media settles
before the reader reaches it.

- `packages/coding-tools`: shared coding-tool schemas and implementations, patch/edit behavior, instruction discovery, and tool guardrails.
- `packages/computer-use-runner`: pinned CUA desktop image, Chromium seccomp profile, persistent Python runtime, and runner checks.
- `packages/event-bus`: event catalog, codecs, typed bus, delivery policy, dead letters, and Redis Streams transport.
- `packages/fs`: filesystem operations, search backends, edit/hashline primitives, and the `FileSystemHost` interface with its local implementation.
- `packages/plugin-runtime`: generic Level 1/Level 2 plugin capability contracts, discovery, loading, lifecycle, and reload management.
- `packages/tool-results`: bounded model-view output, media projection, and encrypted transient artifact storage.
- `packages/utils`: shared Core configuration, environment, model/provider resolution, prompt workspace, skills parsing/discovery, OAuth helpers, logging, and common utilities.

## Core Surfaces

Three concepts must remain distinct:

- The event bus `AdapterPlatform` is a compatibility wire enum and includes values that Core does not implement.
- `BUILTIN_SURFACE_PROTOCOLS` in `apps/core/src/surface/builtin-surface-protocols.ts` is the exhaustive static catalog for the closed `SessionRef`/`MsgRef` platforms, currently Discord, GitHub and native. It owns protocol-specific ref construction, request-ID interpretation, and tool target projection. Catalog membership does not enable a surface or grant trust.
- `SurfaceRuntimeRegistry` in `apps/core/src/surface/runtime-descriptor.ts` contains the executable descriptors installed in one Core process. A descriptor explicitly contributes an adapter and optional adapter ingress, request ingress, relay, workflow-progress, question, thread-control, and health ports. Resolution is exact; it is not inferred from the wire enum or static catalog.

The registry binds one produced-ref-guarded adapter facade and passes that facade to descriptor ports. Caller refs and adapter-produced refs are checked before shared publication, persistence, or workflow progress. Workflow progress additionally gates exact target, binding, and ref correlation and persists permanent-versus-retryable operation policy. The registry is internal composition, not a dynamic surface plugin API.

Discord owns its gateway ingress, allowlists, mention/active router, local message cache/search, and Discord rendering. `discord-allowlist.ts` holds the allowlist rule for ingress, tools, and conversation memory, whose search repeats it in SQL: a channel is allowed by its own id, its server, or, for a thread, its parent channel. `apps/core/src/conversation` owns shared Discord/native conversation-memory indexing, summarization, embeddings, search, and automatic recall. A thread holds one summary entry per distinct subject, and search and recall return entries that point back at their thread. The native DM is indexed as one thread per context window. Agent memory reads include all retained native threads and allowlisted Discord threads; native UI permissions and modification authority remain surface-owned. GitHub owns webhook verification, trigger parsing, API authentication, acknowledgement state, pagination, and GitHub rendering. Shared code must not infer that a wire-valid platform has those capabilities.

Discord conversation materialization is reactive. Startup, worker recovery, and configuration reload
leave inactive channels untouched. The first channel activity after startup or invalidation repairs
its topology; later content-only edits can invalidate summaries without rebuilding membership.
Successful Discord surface message reads and writes update the local search index before scheduling
channel repair. Partial history reads never imply deletion of omitted messages. Repairs remain
coalesced and serialized; interrupted or offline history can stay stale until later activity.

With table rendering enabled and style `image`, Discord's preview/plain/flat final output renders top-level Markdown tables
as 2× PNG attachments and starts a new message after each table. When image table rendering is enabled,
the Discord adapter starts and warms one Chromium browser and page, serializes table renders on that
page, and closes it when disabled or disconnected. Debug logs in `surface:discord:table-image` cover
browser startup, warmup, render waits, layout, screenshots, and shutdown. Correlated
`surface:discord:output` logs time preview completion, final chunk preparation, and Discord sends.
The renderer keeps generated bytes in memory, uses measured column widths, and falls back to the Unicode text renderer on rendering failure or
when a PNG exceeds the 20 MiB upload limit. The image style also falls back to Unicode in other output
modes and streaming previews. Image cells support bold, italic, inline code, strikethrough, Discord
`__underline__`, and nested combinations. Links display their labels. The default style remains
`unicode`; `ascii` also stays text-only.

Trust admission starts at authenticated Discord or native ingress, or verified GitHub webhook ingress. A `SurfacePrincipal` is created only from correlated normalized identity carried through the trusted request path. Protocol catalog membership, descriptor registration, a request header, or a claimed platform cannot create authority; conflicting or missing correlation falls back to restricted behavior.

## Event Delivery

The typed API wraps Redis Streams and decodes complete `Message<unknown>` envelopes through the canonical event codec registry before handlers receive domain messages.

- `work` is a managed durable consumer group with competing consumers.
- `fanout` is a managed durable consumer group per `subscriptionId`; each distinct subscription receives every event.
- `tail` is a non-durable read without a consumer group and may start at the beginning, now, or a cursor.

Every subscription handler returns `Result<void, TaggedError>` and supplies an explicit delivery policy. Success commits. A managed durable error policy may choose `commit`, `retry`, `park-pending`, `dead-letter`, or `stop`; tail does not retry. `retry` uses the package-owned lease, attempt, and capped-backoff policy. `park-pending` leaves durable work in the Redis pending-entry list and is excluded from automatic reclamation. Contract-invalid transport or event data is dead-lettered by the package policy. Throws, malformed Results, and Panics are defects handled by the registered fatal boundary, not ordinary handler failures. Manual fetch decodes the complete batch and fails on the first invalid entry rather than exposing it as typed data.

Core request publication acquires a finite Redis fencing claim before its final durable-state reread.
Only the exact live token can create or observe the `requestDeliveryId` to stream-ID marker. After Core
records that stream ID, one Redis operation confirms the exact marker and removes it with the claim. An
expired or superseded producer token cannot append a request.

`cmd.request.message.requestDeliveryId` is a UUID admission/publication identity, distinct from the
free-form `request_id` correlation header. Core's `shared/request-delivery-id.ts` derives deterministic
UUIDv8 values from namespaced producer identities. GitHub hashes the delivery header with the operation
name, so a replay retains its identity while prompt and interrupt remain separate. A missing header
keeps the existing generated UUID behavior.

Workflow cancellation keeps its original outbox key for ownership and deletion, and normalizes that key
to a wire UUID at publication. Existing UUID keys pass through unchanged; legacy text keys map stably
across engine/store reopen. Successful durable publication, including an already-published result,
completes only the original intent. Publication failures retain it. Cancellation retries rebuild the
same fixed control envelope; this does not relax the prepared-envelope conflict checks for producers
whose context changes between attempts. See [delivery identity compatibility](MIGRATIONS.md#uuid-request-delivery-identities)
for the mapping, persisted-key compatibility and remaining recovery limits.

Durable consumers need stable `subscriptionId` values. The transport maps them to versioned physical groups created at the current stream end by default. `startFrom: "beginning"` replays retained events when a group is first created; it never resets an existing group's durable frontier. The transport leases each invocation, heartbeats live attempts, and reclaims expired attempts with token fencing. Delivery is at-least-once: handlers that perform external effects own their idempotency. The fixed policy allows five attempts before Redis-only dead-letter exhaustion. Managed dead-letter persistence, source acknowledgement, and delivery-metadata cleanup are atomic; ordinary commit atomically acknowledges and removes metadata. `consumerId` identifies one process within a group, and the Redis stream entry ID is the cursor/checkpoint. Tail delivery retains its cursor behavior and no lease.

## Tools, Plugins, And Skills

Lilac uses progressive disclosure, but ownership is more important than the level number.

### Level 1: Agent-Local Tools

Level 1 tools are direct model-callable AI SDK tools assembled for each run. `packages/coding-tools`, `packages/fs`, `packages/bash-safety`, and `packages/tool-results` own portable behavior. Core-specific host, SSH, restricted execution, attachments, artifacts, logging, and bus delegation adapters live in `apps/core/src/tools`. Built-in exposure is declared in `apps/core/src/plugins/builtin`, and `apps/core/src/plugins/manager.ts` applies model, profile, safety, and request context.

Tools aimed at an SSH host (`cwd` of `host:path`, and `ssh.run`) run through `apps/remote-runner`. Core probes the host's platform, uploads the matching static binary by content hash to `${XDG_CACHE_HOME:-$HOME/.cache}/lilac/remote-runner/<sha256>/`, and starts it once per call over the multiplexed connection (`src/ssh/remote-runner-deploy.ts`). The request is the first line on stdin, and stdin stays open for the call; when Core closes it, the runner kills the command's process group and, on Linux, every descendant it adopted as a subreaper. File tools run the same `FileSystem` code as local calls, with I/O going to the runner through `src/ssh/remote-filesystem-host.ts`. Hosts without a bundled target keep `ssh.run` and remote Bash on a shell fallback that also cancels through a process group; their file tools fail. Remote fuzzy search walks the host and ranks with `fzf`, because remote hosts have no fff index.

Native Bash executes with the Core service user's host authority. Static Bash checks, denied paths, redaction, `network`, and `workspaceWrites` are behavioral guardrails, not security boundaries. Use restricted execution or OS isolation when same-user files, secrets, or network access must be unavailable.

### Background Jobs

`apps/core/src/jobs` runs Bash commands that outlive a tool call. `bash` starts a job when its `background` field is set, and the Level 1 `job` tool (`list`, `read`, `stop`) manages jobs afterwards. Both follow `bash`: a subagent profile that allows `bash` with execution enabled gets them, without listing `job` or its plugin. The surface decides the modes. Native and Discord requests get `await` and `service`, because their surfaces can start a turn after a request ends. GitHub requests, heartbeat runs, and restricted sessions get `await` only, so they never start turns on their own. Other surfaces get neither, and `bash` then has no `background` field. Starting a job applies the Bash mode the call would use in the foreground. Native Bash jobs get foreground Bash's guardrails and environment and run as their own process group. Restricted Bash jobs run in the same just-bash sandbox inside Core and write their output when they end. Their time limit, `job stop`, and shutdown abort the sandbox cooperatively, as foreground restricted Bash does, so a host operation that never returns keeps the job running. Jobs exclude SSH targets and have no no-output timeout.

`await` jobs keep their request open: the runner parks it as it does for deferred subagents. `service` jobs let it finish. `background-jobs.db` holds every job, keyed by request and tool call so a replayed launch returns its existing job, and it never stores tokens or environment. Output is sanitized as it arrives, capped at 50 MB per job, and kept in `background-jobs/` for 7 days. Limits are 8 running jobs per session, 64 globally, and a time limit of 30 minutes for `await` and 4 hours for `service`, adjustable to 24 hours.

A job's end is a stored pending event. The runner reads pending events at each turn boundary and at run start, and appends them as `job_event` generated messages marked as tool output. When a `service` job ends, an idle session gets a wake, which only triggers a turn and shows nothing to people unless the agent replies. On native it is an input whose turn has no display message, which the sidebar, read state, and turn rail skip until the agent writes. On Discord it is a request built from the session's latest transcript, with no post to the channel; its request ID binds it to the job's origin message, so it keeps that person's authority and a reply threads under that message. Jobs that end together share a wake, and delivery is at least once: a wake that cannot be delivered retries with backoff under the same wake ID, then waits for the session's next run or a restart. After 10 wakes in a row with no message from a person, events wait for that message.

The agent hears about exits, time limits, and Core restarts, which report a job as `lost`. It does not hear about stops it or the user caused: `job stop`, the user's Stop (which ends `await` jobs only), native settle, archive, delete, rewind past the launch, or its owning subagent ending. Settling stops jobs only when the person has edit access, because settling is a per-user preference. These jobs stay visible in `job list` with their stop reason. A service's Lilac `tools` calls stop working when its request ends, since request capabilities expire with it. A launch that crashes before recording its PID cannot be identified at the next start and may leave an orphan. An `await` job's event, including one lost in a restart, never wakes a session: it waits for its recovered request or the session's next run, as do events of jobs whose surface cannot start a turn. Disabling the `builtin-job` or `builtin-local-tools` plugin removes both `job` and `bash`'s `background` field.

### Context and orchestration

Two Level 1 tools work on conversations, subagents, and workflow runs. `context` (`search`, `read`, `list`) finds and reads them and changes nothing. `orchestrate` (`send`, `interrupt`, `create`) acts on them. Both are built from existing owners; only Discord relays keep records of their own. `apps/core/src/tools/agent-targets.ts` holds the identity and authorization checks they share.

Both tools name targets with one ref format, parsed in `apps/core/src/surface/thread-ref.ts`: `native:<threadId>`, `discord:<channelId or alias>`, `discord:<channelId>:<messageId>` for the Lilac thread a reply to that message continues, and `wfrun:…` for a subagent or workflow run. `#<item id>` names a place in a thread or subagent transcript, or an operation of a scripted workflow run, and `wfrun:…#result` names a run's result. Conversation links, search results, automatic recall, and a subagent's system prompt all map to these refs. `orchestrate` ignores the place, except that it rejects a channel message ref, which could mean either the channel or the message's reply chain.

`context` reads:

- `search` returns places, each with a ref that `read` opens around. A match on a thread's title alone names the thread without a place. It combines conversation-memory summaries (`matchedBy: topic`), the native message index, and Discord message discovery (both `matchedBy: text`), takes them in turn, and keeps at most three places per thread unless `in` names one. `since` and `until` take ISO times or durations.
- `read` pages with `before` and `after`. In the `messages` view of a native thread, `limit` counts only messages with text or files. In the `activity` view it counts stored messages with text, files, tool calls, or thinking, and one that holds several of these gives several items. A page without `before` reaches the oldest item, though a page that ends exactly there can still give a `before` that leads to an empty page. `after` is given even at the newest item, so a later read can pick up what is new; an empty page may have none. A ref with a place opens the page around it. A truncated item, including a run's result, carries `nextTextOffset`; `read` with that item's ref and `textOffset` returns the rest. A subagent read reports the effective model, reasoning, and the options in effect that an agent could set.
- `list` without a scope pages the subagent runs under the caller's root conversation, newest first by keyset cursor. It includes nested subagents, the caller itself, and subagents that agent steps of scripted workflows started from that conversation delegated. Each row marks whether the caller may message or stop it. `scope: user` acts as the run's verified user: it lists threads that user can see, or subagent or workflow runs whose origin is that user, using the workflow `(origin_client, origin_user_id)` index. Workflow rows stay within the caller's project, as `read` requires. Native threads follow native read access, archived threads and the user's own DM included. Discord threads are the channel allowlist, because Discord has no per-user visibility: every allowlisted channel id, plus the stored threads under those channels and the stored sessions in allowlisted guilds, checked against the current config on each call.

What a run may read:

- Trusted native, Discord, and heartbeat runs, and their subagents whose profile includes `context`, may search and read what conversation memory covers: all retained native threads and allowlisted Discord channels. Deleted and ephemeral native threads, rewound turns, and threads with a pending mutation are excluded. This needs `conversation.thread` to be enabled; without it, native runs read what their user can see, and Discord runs read allowlisted channels.
- `view: activity`, which adds tool calls, needs the caller's own access: native read access for the run's user, a linked Discord account, or a relay. A read through memory alone passes the thread-control port no caller, and the port returns messages only.
- A native thread read rewrites a message's web file links to `resource://r1_…` URIs and adds a line for each file the text does not link. A read through memory alone shows file names and types instead, because outside native runs a URI is enough to open the file. A read through a relay gets URIs only for files of the relayed thread.
- A native user whose Clerk profile has a verified Discord account also reaches Discord threads as that account. The link is looked up on each call, so unlinking takes effect within a run. `list` with `scope: user` needs a verified initiator, so Discord primary runs cannot use it.
- A run in restricted safety mode may search and read only the conversation it works for, and cannot `list`. Automatic recall in such a run keeps to the same conversation.
- Subagent and scripted workflow reads keep the workflow store's checks: the caller's root conversation or user for subagents, the caller's project for workflows.

`orchestrate` acts on:

- A subagent run id (`wfrun:subagent:…`) names one assignment. `send` steers the run while the runner holds it as the child session's active run, or starts a deferred follow-up run on the same child session that reports back as a `subagent_result`. An `auto` steer carries the sending request and tool call as `autoFollowUp`; when it misses the child's run, because it arrives after the run ended or the run ends without consuming it, the runner starts the follow-up itself from the child's durable records and reports it to that call. If that dispatch fails, the delivery ends as `follow-up-failed` and the message is lost, because replaying it under the ended child request would run without dispatch authority. The runner never requeues a workflow request's other unconsumed steers as a new prompt, because a child request may run only under its dispatch authority; they end with the run as abandoned deliveries. A follow-up reuses the profile from the completion target and the model settings from the previous agent operation's dispatch policy. An explicit `send` may change them with `model`, `reasoning`, and `options`; such a send never steers, so it waits for any current run. Omitted settings carry over through `followUpRunSettings`: the model always, reasoning while the model is unchanged, and options while the model still resolves to the same provider option namespace. Sent options replace the earlier ones, and `{}` clears them. `steer` on a subagent that is not running starts a follow-up, as `auto` does. `interrupt` cancels that exact run, so an old id cannot stop a newer follow-up; on a run that already ended it names the child's running run, or else its newest queued run, as `liveRunId`. Only the session that launched a child may send to or interrupt it. `subagent_delegate` always starts a new child; it no longer accepts a session name.
- A scripted workflow run id accepts `interrupt` from primary runs within the caller's project. It never accepts messages.
- A `native:` or `discord:` ref is a thread, reached through that surface's thread-control port, which also serves `context read`. Only primary runs act on threads. The Discord port accepts a channel id, mention, or configured alias, applies the same channel allowlist as the surface message tools, and returns posted messages oldest first, with the author of each user message, for both views. Discord primary runs carry no verified initiator, so only native users with a linked Discord account can act through the Discord port. The native port acts as the run's authenticated user, requires the source thread to be theirs, and applies native read and edit access. A send always posts the message; the deployment `crossThreadSend.triggerRun` setting decides whether it also starts, queues, or steers the target's agent. An `auto` send carries the `agent-auto-` command prefix: when its run ends before the steer lands, either at admission or because the runner abandons it, the native store moves its message out of the ended turn and queues it as a follow-up. A person's native steer is requeued the same way when the runner certainly never read it: the runner abandoned its delivery, or rejected it as stale because the run had ended. A `commandId` makes retries idempotent for posts, runs, subagent steers, and subagent follow-ups. A keyed retry returns the first attempt's outcome even after the child changed state. A thread `read` reports each message's input state when it is not simply admitted, so a steer that missed its run and could not be requeued, such as one whose delivery state is unknown at admission, shows as `target-ended`.
- `create` takes no ref and is native only. A native primary run with a verified user starts a thread owned by that user through the native port's `create`, then delivers its first message through the port's `send`, and returns the new thread's ref. Temporary operator conversations cannot create threads, matching `threads.create`. A `commandId` scoped to the source thread makes the thread idempotent, and the first message's key includes the new thread id so the same key from another source thread does not collide. When the first message fails, the error names the created thread.

A Discord `send` comes from a native run whose user has a linked Discord account. The Discord port posts a relay message: a bot mention, a `-# ↪ Sent from Lilac web for <user>` line, then the text. Discord thread identity follows request composition. A channel id names the channel, and `discord:<channelId>:<messageId>` names the Lilac thread that a reply to that message continues. A send to a channel id posts a plain mention: in a mention-mode channel it starts a new thread, queued behind any running request, and in an active-mode channel or DM it joins the channel conversation as a person's mention would. A send to a message posts the relay as a reply to it: a reply to the running request's output steers it, and any other reply starts a request from that message's reply chain, except where the router already joins a person's mention to the running request: in a busy active-mode channel a reply to a user's message steers, and in a busy DM it follows up. A session runs one request at a time, so a relay sent with `mode: steer` while one runs steers that request whichever id the caller named: the router routes it as a steer from its record, and the relay replies to the request's latest output, usually its transient preview, when one exists. The router's `relayAdmission` applies the same rules, from the session mode it last routed under, to report `steered`, `queued`, or `started`. A Discord `read` of a message target expands it with the request composer's reply-chain walk, without admitting projections or registering resources: it starts at the newest reachable compaction checkpoint, shows user messages with their `LILAC_META` line, and replaces bot messages with their request transcripts, so the `activity` view includes tool calls. Item ids start with the Discord message they came from. Channel reads report the running request as `activeRunId`. `mode: queue` is rejected because no message shape waits behind a Discord run. `interrupt` from such a run stops the channel's running request by emitting the Cancel button's `adapter.request.cancel` event with source `orchestrate`; it posts nothing and reports `idle` or `ended` when that request is not running. `discord_relay_messages` in the Discord surface store records each relay under its Discord nonce before the send, because the gateway can deliver the message before the send returns its id; a `commandId` scoped to the sending user, native thread, and channel derives the nonce, so a retry posts once and two runs never share a relay. `discord_relay_results` keeps what the first keyed send reported, and a retry returns it before looking at the channel again. Only a bot message with such a row is a relay. The adapter admits it as the linked user, without the mention and source lines, and request composition writes the real provenance into its `LILAC_META` line: the bot as the author and `relay.source` naming the native thread and user. `discord_relay_refs` links the relay message and the consuming request's output messages, including those it had already posted when a relay joined it, back to the relay. A Discord run reads a native thread that has a relay ref in its own channel as that thread's user, tool calls included.

Agents set provider options with `options` on `subagent_delegate`, `orchestrate send`, and workflow `agent()`. `scripts/generate-provider-option-schema.ts` emits JSON Schema per provider namespace from the AI SDK option types and, for `claude-code`, a pick of the Agent SDK `Options` and `Settings` that the bridge forwards. Config validation reads the same schema and warns on unknown keys. `packages/utils/model-provider-agent-option-schema.ts` hides the keys Core owns or derives from `reasoning`, rejects invalid agent options with their paths, and namespaces the rest for the selected model's provider. Model resolution merges them over alias options on the head model only, so a fallback model runs with its own options. The policy stores them as `options`, and `model_catalog` returns the agent-visible schema on exact lookups.

Native shows any input authored by the `lilac` service user, from `surface.messages.send` or `orchestrate`, as Lilac's assistant message when the input opens its own turn, whether that happens at once or after it waits in the queue. A steer stays an input inside the active turn.

The `builtin-context` plugin enables `context` on native, Discord, and heartbeat runs, restricted safety mode included. The `builtin-orchestrate` plugin enables `orchestrate` on native and Discord runs outside heartbeat sessions and restricted safety mode, for primary runs and for subagents whose profile may delegate within the depth limit. A subagent may send to or interrupt only its own children. A subagent's system prompt gives the ref of its user's conversation and, when another subagent delegated it, that subagent's run, so it can read either with `context`. `send` returns once the message is accepted and does not wait for a reply. Only native primary runs get `create`. Subagent results still resume the parent through deferred delivery.

### Level 2: Core Tool Server

Level 2 is Core's Elysia tool service in `apps/core/src/tool-server`, consumed by `apps/tool-bridge/client.ts` and commonly reached by an agent through Level 1 Bash. The same Core plugin manager owns Level 1 and Level 2 registration. Built-ins are composed from `apps/core/src/plugins/builtin`; external plugins are trusted process code discovered under `${DATA_DIR}/plugins` through `packages/plugin-runtime`.

The plugin manager retains each generation while Level 1 toolsets or Level 2 calls hold it. Reload
publishes a new generation and retires the old one; destruction waits for its final holder to release.
Reload does not wait for the active agent run that may have requested it.

Level 2 callables settle with actual `better-result` Results. Expected failures carry the closed
`ServerToolFailure` contract; raw returns are invalid and throws are defects. Core projects Results
onto the strict `{ status: "ok", value } | { status: "error", error }` wire envelope, and the
`tools` CLI writes successful values to stdout and failure JSON to stderr with kind-specific exit
codes. Successfully produced report and diagnostic payloads remain successes even when their
findings are negative. See `PLUGIN_AUTHORING.md` for authoring details and `MIGRATIONS.md` for the
clean-break migration.

`generate.image` executes caller-written JavaScript in a fresh Bun process with the caller's cwd and
Core's container environment. Discovery lists configured OpenAI, OpenRouter, and xAI providers; the
script's `providers` global supplies resolved endpoints and credentials. The built-in `image-generation`
skill owns the default model catalog and native request recipes. Scripts save images and print paths;
the tool returns bounded stdout/stderr, exit status, and truncation state. This is trusted native
execution and is unavailable to restricted sessions. `generate.video` retains its model-based interface.

Request capabilities bind request context, cwd, profile, callable authority, and expiry. They constrain agent calls but are not general public HTTP authentication. The Core tool server belongs on a trusted host/network. Core also owns configured MCP clients process-wide; MCP tools join the run-scoped catalog only through the Core manager and profile policy.

Core ingress resources use opaque `resource://r1_<128-bit-id>` capabilities. The shared Core resource
module validates and resolves them for provider media, Level 1 `read` and `grep`, Level 2
`resource.materialize` and `attachment.add_files`.
`resource.materialize` writes an ordered selection into the invoking `tools` CLI process cwd without
overwriting existing files. The server keeps the capability-authorized cwd separate from that
invocation cwd, and restricted requests can materialize only under their private `/tmp` mapping. Text
and unsupported binary attachments stay marker-only until a tool opens or materializes them.

Core transient tool results use `resource://t1_<128-bit-id>` through the same `read`, `grep`,
`resource.materialize`, and `attachment.add_files` entry points. The run-scoped transient adapter keeps
session authority, TTL, quota eviction, encryption, and paging in `packages/tool-results`; it does not
create retained resource rows or transcript references. Core still accepts `tool-result://<uuid>` as a
compatibility input.

### Level 3: Skills

Skills are `SKILL.md` bundles discovered from Core-owned state plus supported workspace/user compatibility roots. They are metadata-first instruction bundles loaded on demand; discovery does not execute scripts. Parsing and discovery live in `packages/utils/skills.ts`. See `docs/skill-authoring.md`.

Plugin code and skills are different extension mechanisms. Plugins execute trusted code and can contribute Level 1 and Level 2 capabilities. Skills contribute instructions and resources to an already-authorized agent. See `PLUGIN_AUTHORING.md` for the plugin contract.

## Workflows

Core has one current programmatic workflow runtime, `lilac-workflow-js-v4`, under `apps/core/src/workflow`.

- Definitions are JavaScript files in `<project>/.lilac/workflows` or `${DATA_DIR}/workflows`. The request capability's server-authorized cwd selects the project; a shell's later `cd` does not change that selection.
- A run is pinned to immutable source, input-schema, resource-policy, project, and runtime identity. Durable triggers pin that revision and origin when created and later fire without another human review.
- Workflow programs orchestrate; subagent permission profiles authorize. `agent()` requires a `profile` naming a configured permission profile (`agent.subagents.permissions`, with built-in `full` and `restricted`) plus optional cwd, model, reasoning, provider options, and label. The selected profile owns Level 1 tools/plugins, Level 2 callables/plugins, Bash mode, writes, network behavior, and delegation exactly as it does for direct subagents. Retired role names resolve as `explore` to `restricted` and `general` or `self` to `full`.
- Agent cwd is free-form, absolute or relative to the invocation project, and may address any path available to the service UID. Native Bash remains host-authority execution.
- The immutable resource policy bounds agent concurrency and count, nesting, allowed wait kinds, and per-operation idle time; separate limits bound source, input, operation output, and final result sizes.
- The deterministic program child is a plain `bun --smol` subprocess with deterministic-global lockdown and an NDJSON host protocol. It is not an OS security sandbox. The host owns cancellation, operation-idle, output-size, and protocol limits. A workflow has no total wall-time limit.
- Current host operations are agent orchestration, phase/parallel/pipeline composition, Discord-only `waitForReply`, and `sleep`. Reply waits are limited to the authenticated originating Discord session and user.
- Journals, dispatch epochs, owner fencing, pinned resolved-model identity, waits, triggers, cancellation, terminal receipts, generated subagent runs, and progress actions are durable. Replay reuses operation identity rather than rerunning completed effects.
- Operation cancellation and its outbox intent commit together. The engine publishes the normalized delivery UUID through the same durable request bus as other producers, then deletes the original stored intent key after success. Pending legacy keys need no database rewrite.
- Recurring reconciliation selects expired running claims before applying its page limit and takes them over through the same atomic claim fence used for startup recovery. Live owners renew their claims through heartbeats.
- Primary-created runs, ordinary workflow children, durable triggers, and generated subagent runs share the global active-run cap. Shared filesystem or external operations may race.
- Progress projection is durable and independent of request output relays. Live-parent completion delivery is durable; when the parent cannot be restored, terminal output remains available through workflow progress/result state.

Workflow SQLite state is authoritative for execution and recovery. Do not reintroduce historical approval envelopes, workflow-specific tool authority, worktree isolation, or old workflow schemas without an explicit product and migration decision. Read `MIGRATIONS.md` before changing this contract.

## Storage And Durability

### Core

`DATA_DIR` defaults to `data/` and groups several categories:

- Operator-managed configuration and extensions: Core/MCP config, prompt workspace, skills, plugins, custom commands, personal workflow definitions, web themes (`themes/`), and the default tool workspace.
- Secrets and credentials under `secret/`. Tool denylists and redaction reduce accidents, but same-user native code can bypass them; the directory is not an OS security boundary.
- SQLite state for Discord cache/search and conversation threads, discovery, agent transcripts and continuation bindings, workflows, durable request delivery, background jobs, and the agent-run WAL. The workflow database path may be selected separately by `SQLITE_URL`.
- Transient or rebuildable artifacts and caches, including bounded tool-result artifacts and filesystem-search caches.

Core-managed opaque bytes live behind `packages/blob-storage`. Domain databases, Redis messages, and
dead-letter evidence keep only `BlobHandleV1` or `BlobRefV1` plus domain metadata. One configured local
or S3-compatible adapter owns byte integrity, exact logical expiry, physical cleanup, and pending-upload
fences. References do not reveal the adapter, path, bucket, endpoint, or credentials. Domains retain
ownership, quota, encryption, and deletion policy; the blob module has no cross-domain reference table.
Workflow artifacts first complete an expiring staged upload, persist publication ownership, then adopt
that exact object as durable and register its canonical reference. Startup and existing maintenance
reconcile publication intents and retry duplicate cleanup. Staged bytes are not readable before adoption.
Expired unfinished uploads retain cleanup ownership until byte-write completion is confirmed. Existing
maintenance revisits these records to delete late writes and advances past them to service other objects.
See the [workflow artifact publication design](docs/architecture-blob-publication-design.md) for the
ownership and concurrency decisions.
At runtime, only the Core composition root constructs and closes the store. The offline migration task
owns and closes its separate store. Providers and surfaces open references through registered
materialization modules immediately before use.

Core's transcript database retains surface-message aliases after surface deletion. Deleted aliases
remain valid for transcript lookup and request lineage; recovery targets and surface-coverage checks
use live aliases only. Transcript deletion removes both live and deleted aliases. Deleted aliases
without a transcript expire under the configured transcript age limit. A failed terminal transcript
save produces a failed request outcome through the runner's ordinary failure path.

Core's transcript database also owns resource metadata and retained transcript or surface-projection
references. A structured resource part contains only the opaque URI and display metadata. Discord
attachment IDs, signed CDN URLs, and blob object IDs do not enter messages or model markers. The
resource module refreshes an origin URL in memory, streams at most 512 MiB into BlobStore, verifies the
result, and attaches the cache reference with compare-and-swap semantics. Automatic image viewing
passes through verified JPEG, PNG and WebP images up to 1 MiB, plus static GIFs for providers
that support them. For larger images and other formats, Core caches a separate expiring PNG or
JPEG preview under that limit. ImageMagick decodes HEIC and HEIF for `Bun.Image`.
Model messages include a loss-of-detail note and the original resource URI. Preview metadata lives
in the resource record. Original reads and downloads are unchanged. Failed conversions include
manual conversion guidance. PDFs up to 25 MiB may become verified byte-backed provider parts.
Claude Code receives images only.

Legacy resource resolution treats an exact retained resource URI as a capability. Native resource
access also requires current visibility of the origin thread, including cross-thread references.
A primary native run needs verified ingress for this check. A subagent or workflow agent uses the
initiator from its durable workflow origin, so it reaches the resources its user can see when that
user started the root thread.
Plain text containing a URI does not add retention or create a provider file part. When the final
structured transcript or projection reference is deleted, the URI stops resolving. Maintenance first
deletes any resource-owned cached blob, then removes the unretained resource row. Failed blob deletion
leaves the row for a later retry.

`request-delivery.db` owns both accepted request work and the agent-run WAL. Accepted work is the recovery
floor. The WAL stores the latest replay-safe `StoredMessageV1` checkpoint and one predecessor,
recovery-safe lineage, retained control outcomes, and active or terminal state. The runner writes
checkpoints through a serialized, coalescing background worker, so model and tool work can advance before
the latest checkpoint becomes durable. Startup joins both sources while the runner is paused,
terminalizes terminal heads, restores active heads, and starts accepted work without a head from its
original messages. Journal corruption resets only journal progress and never rewrites accepted work.
Publication also writes a receipt that outlives the delivery record for 7 days; the GitHub webhook
server checks it to drop redeliveries after a restart.

Agent recovery is at-least-once. A crash can repeat model calls, tools, controls, external effects, or a
terminal surface write. Ordinarily, a run becomes terminal when Core initiates its terminal output write.
An exhausted failure with unresolved native input preserves accepted deliveries, its workflow claim,
and a nonterminal WAL checkpoint before publishing failure feedback. That work resumes through startup
recovery; there is no live recovery scheduler after retry exhaustion. Core does
not wait for a Discord or GitHub acknowledgement. Discord recovery best-effort reconnects to the latest
durably linked output message. A missing, deleted, or uneditable message falls back to a fresh reply.

Runtime startup does not open `graceful-restart.db`. Existing files are inert. The offline unified blob
migration keeps a frozen graceful-snapshot decoder only so it can classify and discard supported legacy
blob-bearing snapshots; runtime code has no graceful-snapshot import path.

Redis Streams is separate durable bus state. Project workflow source lives in each project's `.lilac/workflows`, outside `DATA_DIR`. The workspace operated on by tools is user data, not Lilac metadata.

### Computer use

The gateway owns `/data/computer-use.sqlite`, separate from Core storage. Schema 1 stores session and
runtime identities, port reservations, lifecycle state, viewer credentials, idle timeouts, and expiry.
Its Docker containers own the temporary desktop filesystem. Startup retains only matching usable,
unexpired ready runners and removes owned outliers; SQLite does not restore a lost desktop. See
[computer-use operation](docs/computer-use.md) for cleanup, volume ownership, and deployment.

### Provider-Owned State

`packages/agent/agent-executor.ts` owns logical runs, ordered input IDs, canonical commits, and host
authority. Adapters own model calls, transport, response chains, tool scheduling, and native controls.
`apps/core/src/agent` selects and constructs adapters and supplies Core history, compaction, and lifecycle
services. Model fallback disposes the previous execution before constructing its replacement. Core's
bus runner retains durable delivery, lineage/storage finalization, resource authority, and publication.

Core selects native OpenAI and Codex adapters for WebSocket execution. Codex owns OAuth/account headers,
stateless request normalization, backend event repairs, and its SSE fallback. Codex steering remains at
turn boundaries. The OpenAI adapter gates native steering to exactly `gpt-6-astra` in compatible
single-agent settings. Conversation binding and automatic compaction use boundary delivery.

Native tool discovery uses client-executed OpenAI `tool_search` on the official OpenAI API and
Codex native paths for the supported GPT-5.4, GPT-5.5, GPT-5.6, and GPT-6 Astra model families.
The runner supplies deferred catalog declarations through the agent context; local execution still
uses direct-plus-selected tool authority. Search reuses Core's `find_tools` ranking and lineage
selection, while the adapter appends schema-bearing `tool_search_output` items instead of changing
top-level tool declarations. Search-call and schema-snapshot metadata lives in existing message-part
`providerOptions`. Inherited selections missing from retained loading records receive a stable
`additional_tools` seed attached to the new prefix's first message. Replay uses the original snapshots
even after catalog reload; current local authority and validators still decide whether a call can run.
The adapter owns loading projection, and the executor commits its prepared canonical metadata.

AI SDK paths, including OpenAI and Codex SSE, keep portable discovery. Their model-view projection
removes native search metadata and item IDs while retaining ordinary `find_tools` exchanges and
selected declarations. Unknown endpoints/models, explicit conversation/previous-response binding,
tool-choice restrictions, configured server compaction, and retained opaque compaction items also
keep portable discovery. Local compaction can restore inherited selections through a new native seed.
Claude Code continues to own discovery through its existing `ToolSearch` bridge.

Both adapters share the official OpenAI SDK transport, connection leases, continuation matching, and
output reconstruction. A reusable socket survives executions with a five-minute idle expiry; concurrent
executions use dedicated sockets. Credentials and endpoint determine connection reuse. Cached response
IDs expire after 30 minutes. A rejected internal previous-response optimization retries once with full
input before exposing output. Codex turn state survives matching failed-request retries and pending tool
continuations, but does not carry into a new user turn after a completed answer. A narrow patch to the
pinned SDK restores the existing bridge's empty/non-object JSON tolerance and binary UTF8 JSON decoding.

Auto transport may fall back to SSE before submission. The AI SDK WebSocket bridge also retries over
SSE after a message-too-big close (1009) if no WebSocket message has arrived. Other connection loss
after submission retires and reconciles the attempt. Acceptance reserves an input, while successor
creation establishes its canonical position. Socket, continuation, and steering state remain process-local. Existing accepted
controls and checkpoints provide the recovery floor. Conversion preserves AI SDK-compatible durable
messages and provider metadata, including IDs that Codex omits from its outgoing requests.

Native Responses diagnostics use the `agent:responses` logging module. Core supplies request and session
IDs; execution and connection scopes add attempt, connection, and response IDs where available. Logs
cover adapter selection, connection reuse and retirement, continuation decisions, retries, steering,
fallback, and termination. Opt-in `LILAC_LLM_WIRE_DEBUG` traces use the existing directory, byte limits,
event limits, and shared redaction/writer in `packages/utils/llm-wire-debug.ts`. Native traces record
outgoing events after request normalization and continuation selection and incoming SDK events before
provider repairs. Reused connections attribute events to the current lease; idle events omit request
ownership. Payloads belong to the opt-in traces, not operational logs.

`AiSdkPiAgent` is a delegating compatibility facade. The WebSocket-to-SSE utility remains in use
by legacy Codex OAuth consumers; native Core WebSocket execution does not depend on that emulation.

Claude native authentication, configuration, and transcripts live under `CLAUDE_CONFIG_DIR` or Claude's own default, outside Core stores. Lilac persists only its own bindings and attempt metadata and does not own Claude credentials or transcript retention. See `docs/claude-code.md` for the continuation and deployment contract.

Persisted formats are trust boundaries. Their codecs distinguish current, migrated, valid missing-defaulted, unsupported-version, malformed-serialization, and corrupt-field outcomes as applicable. Reads do not silently rewrite data. SQLite state transitions that pair domain changes with outbox records must remain atomic. Read `MIGRATIONS.md` and `scripts/architecture/README.md` before changing any stored contract.

## Trust And Failure Boundaries

- External HTTP, Redis, SDK, MCP, SSH, filesystem, subprocess, and persistence values are decoded or projected at registered boundaries before entering domain code.
- Open protocol values are normalized into closed local unions with explicit fallbacks. Internal services should not carry domain-bearing `unknown`.
- Expected failures use domain-owned `Result` error unions, including terminal errors for fallible streams. Production code composes Results declaratively rather than reading their branch discriminants. A positive `isErr()` guard may settle only an immutable local produced directly by object-form `Result.try` or `Result.tryPromise`; the registered SQLite rollback adapter separately owns its direct Err check required before driver commit. `Panic` is reserved for registered hard invariants and defects and must not be converted into an ordinary error.
- Object-form `Result.try` and `Result.tryPromise` are the intrinsic external-exception capture boundaries; their catch functions return closed data and never throw, reject, or signal a host. Production `TryStatement` syntax is forbidden. Framework signaling, rollback sentinels, compatibility output, and defect supervision remain allowed only at exact registrations in `scripts/architecture/manifest.ts`. Cleanup uses lexical disposal when its suppression semantics are valid, or explicit Result settlement when failure precedence matters. The manifest also registers event delivery, persisted codecs, SQLite transactions, tool codecs, and cross-workspace consumers.
- Presentation receives closed render-ready projections, not raw SDK/tool payloads or ad hoc parsers.
- Core's Level 2 server has no public authentication contract. It listens only on loopback and the Unix socket; keep it off public networks.
- Plugins, native tools, workflow agent processes, and other same-user processes are trusted code with service-user authority unless an explicit restricted or OS-isolated boundary says otherwise.

Run `bun run lint:architecture` for the semantic and production-syntax architecture gate. The root `bun run check` runs the generated-code, lint, test, typecheck, architecture, and format gates concurrently and skips gates whose inputs match a recorded pass; `bun run ci` runs the same gates without reuse, split across CI jobs by `scripts/run-gates.ts --group` and `--shard`.

## Proactive heartbeat

The existing idle-only heartbeat lane runs an editable workflow in `prompts/HEARTBEAT.md` and maintains
Markdown watches in `prompts/heartbeat/WORK.md`. The built-in `heartbeat` skill owns setup, verification,
and progressive migration guidance. Core seeds missing files from its assets without overwriting
customized files or migrating legacy notes automatically. Watch due times, discovery progress, lessons,
and delivery overrides are agent-maintained prose, not scheduler or database contracts.

Setup asks for a default surface destination; native is optional. Explicit watch targets retain their
concrete thread IDs. Heartbeat capabilities allow skill reads and recent-agent-write discovery. Native
surface tools accept verified native authority or trusted cross-surface agent capabilities; the latter
use the configured owner's existing thread access, while other users' DMs remain private. Heartbeat
posts do not trigger destination runs. See `docs/heartbeat.md` for deployment tests and limitations.

## Runtime Lifecycle Invariants

`apps/core/src/runtime/create-core-runtime.ts` is the composition root. Its exact startup ordering is an implementation detail; preserve these phases and invariants:

- **Prepare:** establish `DATA_DIR`, configuration, stores, artifact/MCP services, and the built-in surface runtime registry before exposing dependent work.
- **Admit safely:** install adapter-event and durable wait/action consumers before connecting producers that could emit matching events.
- **Expose output before execution:** connect and validate registered adapters, establish workflow projection and tool services, then start request ingress and relays before the agent runner can publish replies.
- **Recover accepted work:** start the agent runner paused, load agent-run journal heads, join them to accepted request deliveries, reconcile terminal heads, enqueue active checkpoints and original accepted work, then activate every recovered session queue. Journal failure resets progress or disables journaling for that boot without blocking request recovery.
- **Enable durable producers:** triggers, workflow execution, heartbeat, and background workers start only when the durable queues or consumers needed to avoid losing their work are available. Overall readiness waits for recovery and the remaining required services, and is withdrawn when critical subscriptions become unhealthy.
- **Drain before release:** stop ingress and request producers first, drain agent and relay work to a bounded deadline, then stop consumers and release surface, store, and bus resources. A run interrupted at the drain deadline remains accepted and recovers from its WAL checkpoint or original work. Settle local resource cache fills before closing the shared BlobStore. Surface lifecycle cleanup follows registry ownership and reverse-order release where required; cleanup is best-effort without hiding Panics.

These invariants matter more than a fragile numbered list. Update this section only when the lifecycle contract changes, not when independent setup calls move within a phase.

## Where To Change Things

- Event names, payloads, routing, keys, or codecs: `packages/event-bus/lilac-spec.ts` and compatibility fixtures; delivery behavior belongs in `event-delivery.ts`, `lilac-bus.ts`, and the transport.
- Core process composition or lifecycle: `apps/core/src/runtime/create-core-runtime.ts`, `compose-builtin-surface-runtimes.ts`, and `surface-runtime-lifecycle.ts`.
- Surface ref semantics versus executable participation: `apps/core/src/surface/builtin-surface-protocols.ts`, protocol modules, `runtime-descriptor.ts`, and the platform's runtime descriptor.
- Discord request admission and queue selection: `apps/core/src/surface/discord/discord-request-router.ts`.
- Core resource URI, origin, cache, classification, access, and materialization behavior:
  `apps/core/src/resource`; Discord origin refresh belongs in
  `apps/core/src/surface/discord/discord-resource-origin.ts`.
- Shared run/input/history policy: `packages/agent/agent-executor.ts`; provider execution:
  `packages/agent/adapters` and `packages/claude-code-bridge/claude-code-agent-adapter.ts`; Core adapter
  composition: `apps/core/src/agent`. Core bus/session policy stays in
  `apps/core/src/surface/bridge/bus-agent-runner.ts`.
- Portable coding tools: `packages/coding-tools`, `packages/fs`, `packages/bash-safety`, and `packages/tool-results`. Core host adapters belong in `apps/core/src/tools`.
- Core Level 1 or Level 2 exposure: `apps/core/src/plugins/builtin`, `apps/core/src/plugins/manager.ts`, and the implementation under `apps/core/src/tools` or `apps/core/src/tool-server/tools`.
- Plugin contract, loading, or lifecycle: `packages/plugin-runtime` and `PLUGIN_AUTHORING.md`.
- Core HTTP tool serving, request capability, or health: `apps/core/src/tool-server/create-tool-server.ts`, `request-control-authority.ts`, and `health-state.ts`.
- Skills parsing and Core discovery: `packages/utils/skills.ts`; authoring guidance: `docs/skill-authoring.md`.
- Workflow definition, runtime, persistence, scheduling, waits, or progress: the corresponding owner in `apps/core/src/workflow`; Level 2 adaptation is `apps/core/src/tool-server/tools/programmatic-workflow.ts`.
- Core config/model/provider/prompt behavior: `packages/utils`; config version changes also require
  `docs/core-config-migrations.md`.
- Reading, validating, patching, and writing `DATA_DIR/{core,mcp}-config.yaml` for native settings
  and the `config.*` callables: `apps/core/src/runtime/config-files.ts`.
- Core managed opaque bytes, adapter behavior, handle/reference codecs, integrity, or expiry:
  `packages/blob-storage`; domain retention and ownership stay with the consuming Core module.
- Architecture boundary registration or a new workspace: `scripts/architecture/manifest.ts` and its focused tests; read `scripts/architecture/README.md` first.
