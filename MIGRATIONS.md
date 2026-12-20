# Upgrade and rollback reference

Use this reference before changing deployed binaries or stored-data formats. Configuration-file
conversions are in [Core configuration upgrades](docs/core-config-migrations.md); native setup and
day-to-day behavior are in [Native surface](docs/native-surface.md). Git history retains the sequence
of feature introductions. This file keeps the cutover steps and compatibility constraints that still
matter when upgrading an older installation.

## Plan the cutover

1. Identify the installed build, config version, and database schema versions. Configuration,
   native protocol, and SQLite schema versions are independent.
2. Drain work when repeated external effects would be harmful, then stop Core and other producers.
   Recovery is at least once; a backup cannot undo a tool's external effects.
3. Back up Core databases, managed blob storage, and required Redis state as one consistent set.
   Use a coordinated shutdown or consistent SQLite backup; copying a live database without its WAL
   can lose accepted work. Preserve configuration and credential files privately.
4. If transcript storage predates schema 6 or workflow storage predates schema 26, run the offline
   blob migration below before starting current Core. Later supported schema migrations run at startup.
5. Apply configuration and caller conversions. Upgrade Core, tools, web, and shared clients together;
   update the optional computer gateway as described below. Reload old browser tabs.
6. Verify startup health, a new request, retained history, resource reads, and configured integrations.
   Verify native deployment settings and subagent authority after adopting v3.

Rollback uses the matching pre-upgrade databases and blob storage together. Current workflow schema
29, transcript schema 15, and native schema 8 are not readable by older builds. Strict record codecs
can also change within a schema version; a matching version number alone does not establish downgrade
compatibility. Keep producers stopped while restoring. Never remove migration markers to force an
older binary to open current data.

## Configuration and caller changes

### Tool server, login and review hardening

- The tool server's TCP port (`LL_TOOL_SERVER_PORT`, default 8080) now listens on `127.0.0.1` only.
  Clients on another machine or container must run beside Core or use an SSH tunnel.
- `POST /reload` requires the `x-lilac-operator-token` header. `tools onboarding.reload_tools` is unchanged.
- `/health`, `/healthz` and `/readyz` return only `ok`, `live` and `ready`, with the same status codes.
  Send the operator token to get the previous full response.
- Local login counts failures per client address. Behind a reverse proxy, the proxy must append the
  client address to `X-Forwarded-For`; see [Native surface](docs/native-surface.md).
- GitHub review requests run only when the requester has write access to the repository. A push restarts
  a running review only when the pusher has write access. Core ignores review requests while it cannot
  look up its own GitHub login.
- Restricted requests can fetch only public web addresses, with `fetch` or `read`, and cannot use
  browser mode. Core checks only the starting URL before it hands a page to an extraction provider, so a
  self-hosted Firecrawl must block private addresses itself. A configured
  default mode of `browser` becomes `auto` for them. Trusted requests are unchanged.

### Installed web themes

Core now serves web color themes and styles from `apps/core/builtin-themes/` and
`DATA_DIR/themes/` through the new `appearance.themes` procedure, so deploy Core and web together.
A newer web client on an older Core shows only the bundled Lilac theme. Saved theme selections keep
their ids (`catppuccin`, `github`, `kumo`, `geist`); an id Core does not serve renders as Lilac. The
browser caches the selected themes under `lilac-theme-cache-v1`. No stored data needs migrating.

### Lilac sessions for Clerk sign-in

With Clerk authentication, Core now issues a 90-day session cookie through the new
`POST /api/auth/session` route and adds `GET /api/auth/devices`,
`DELETE /api/auth/devices/<id>` and `POST /api/auth/logout-all`. Deploy Core and web together and reload
open tabs. A device with a live Clerk session moves to a Lilac session by itself; others sign in once more.
Local password sessions do not change. The native database moves to schema 8, so restore a pre-upgrade backup
before rollback. Signing in again is the only effect of losing the new table.

### Voice input

Config v3 adds an optional `voice` section. `voice.transcription.model` turns on composer dictation;
cleanup defaults to the `fast` slot. Older builds ignore the section with an unknown-key warning.
Core adds the `voice.status` and `voice.cleanup` procedures and the
`POST /api/voice/transcriptions` gateway route, so deploy Core and web together. Audio only works without
transcription. The browser saves the selected mode under `lilac-voice-mode-v1`. Until a user picks
a mode, the old `lilac-voice-keep-audio-v1` value of `true` selects Text and audio, otherwise Text
only is the default. Older clients keep using the old preference. Stored audio attachments on a
model without audio input include `resource.materialize` guidance after their placeholder.

### Anthropic prompt caching

Before upgrading, change `anthropic_prompt_cache: true` to `anthropic_prompt_cache: legacy` wherever
you want to keep explicit breakpoints. The new default uses five-minute automatic caching on
first-party Anthropic agent calls. See [Core configuration upgrades](docs/core-config-migrations.md#anthropic-prompt-caching)
for opt-out and rollback instructions.

### MCP OAuth callback through the native gateway

When `surface.native.enabled` is true, MCP OAuth redirects to
`<surface.native.publicUrl>/api/mcp/oauth/callback` and Core no longer listens on
`localhost:1456`. This also applies when `publicUrl` keeps its `http://localhost:8789` default. Add
the new redirect URL to each static OAuth client (`client.type: static`) before signing in again;
tokens already stored keep refreshing. Dynamic clients now record `redirect_uris` in their credential
file. The next sign-in after the callback URL changes registers a replacement client and saves it
with the new tokens; older builds ignore the field. `config.mcpStatus` gains `oauthCallbackUrl` and
the owner-only `config.authorizeMcp` procedure is new, so deploy Core and web together.

### Named OpenAI-compatible servers

Config v3 adds `models.providers.openaiCompatible` for refs of the form
`openai-compatible/<server>/<model>`. Existing `openai-compatible/<model>` refs keep using
`OPENAI_COMPATIBLE_BASE_URL` unless a server name matches their first segment. Older builds ignore
the new field with an unknown-key warning and send `<server>/<model>` to the env endpoint, so move
models off named servers before downgrading. No stored data changes.

### Native transport selection

Native deployment settings add `transport`, with `auto`, `websocket`, and `http-sse` values.
Existing deployment records decode a missing field as `auto` without rewriting the record.
Bootstrap responses publish the policy, and deployment changes trigger the existing bootstrap resync.
Deploy Core, web, and TUI together because older strict wire decoders reject the new fields.
Before downgrading, remove `transport` from the stored deployment settings or restore a pre-upgrade
backup. The native database schema version is unchanged.

For v3, follow the [ordered upgrade procedure](docs/core-config-migrations.md#upgrade-procedure).
V1/v2 remain readable. Their legacy profile model choices are ignored; delegated models are selected
per call. V3 changes default delegated authority from restricted to full when the caller can grant it.
The installer previews resolved permission profiles before writing and preserves the config version.

### Subagent permission profiles and config v3

Subagent role profiles (`explore`, `general`, `self`) are replaced by named permission profiles under
`agent.subagents.permissions`, with built-in `full` and `restricted`. `subagent_delegate` takes
`model`, `reasoning`, and an optional `permissions` name instead of `profile`, and its result returns
`permissions` instead of `profile`. A child may request only profiles within its own authority.
Workflow `agent()` keeps its required `profile` option; the value now names a permission profile
other than `primary`. Workflow runs do not record who started them, so a subagent may call
`workflow.run.trigger`, `workflow.run.resume`, or `workflow.trigger.create` only when its profile can
delegate and holds the authority of every configured profile.

Every subagent loads the worker prompt (`AGENTS.md` and `TOOLS.md`) with one subagent overlay, the
skills section, and a list of the unloaded prompt files with their paths. The former `self` profile
loaded the full persona prompt; no subagent does now. Subagents run the delegated model alias, or
`models.main` when none is named.

Stored data keeps the existing `profile` fields. Workflow dispatch policies, completion targets,
agent-run checkpoints, request headers, and the native `subagentSummary.profile` field now hold any
permission profile name. Names written before this change resolve when no configured profile has
that name: `explore` to `restricted`, and `general` or `self` to `full`. Frozen v1 and v2 configs
keep a `general` profile with its configured authority, so their stored `general` runs keep it. A run
whose profile name no longer resolves fails model resolution, and its tool checks grant nothing.
Plugins receive the profile name as a string in `subagentProfile` and `Level1RunProfile`.

Config files need `configVersion: 3` to configure permission profiles; see
[`docs/core-config-migrations.md`](docs/core-config-migrations.md#v3). Frozen v1 and v2 configs keep
parsing. There is no database migration. Deploy Core and web together so the web client accepts
profile names other than the three former roles.

### Context tool and orchestrate actions

The Level 1 `context` tool takes over the `list`, `search`, and `read` actions of `orchestrate`, which
keeps `send`, `interrupt`, and `create`. Both tools name targets with `ref` (`native:<threadId>`,
`discord:<channelId>`, `wfrun:…`) in place of `id` and `client`. The change is one step: there are no
aliases for the old arguments, and stored transcripts keep the old calls as history.

- A custom subagent profile whose `level1.tools` lists `orchestrate` but not `context` loses those
  reads. Add `context` to `level1.tools`, and `builtin-context` to `level1.plugins` if that list is
  explicit.
- The v3 `restricted` profile, and custom profiles that omit the matching `level1` fields, gain
  `context`. A custom profile that sets both lists and may delegate needs `context` before it can
  delegate to `restricted`, because a caller cannot grant a tool it lacks. Frozen v1 and v2 defaults
  do not change.
- Runs in restricted safety mode gain `context` for their own conversation only. Automatic recall in
  those runs no longer brings in other conversations.
- Automatic recall entries carry a `ref` that `context read` opens when the run has `context`.
- A customized `TOOLS.md` in the data directory is not rewritten. Update any text that tells agents to
  read or search with `orchestrate`.
- The telemetry proxy Worker drops the `context` tool name and its argument keys until it is
  redeployed.

### Discord threads inherit the channel allowlist

A channel in `surface.discord.allowedChannelIds` now also admits its threads and forum posts for
messages, slash commands, and tools, as conversation memory already did. Those used to need the thread
itself or its server allowlisted. After the upgrade Lilac can respond and read in every such thread it
can see, private ones included; the router settings still decide when it responds. There is no setting to
exclude a single thread; limit what the bot can see with Discord permissions. Servers in
`allowedGuildIds` behave as before.

Buttons, question forms, and `/model` autocomplete now check the allowlist too. Old buttons in a channel
you have since removed from it answer "Not allowed in this channel."

### Config v3 retired tools and settings

`content.inspect`, `surface.messages.search`, and `attachment.download` are removed without aliases
for every config version. Migrate callers to ordinary media reads or a capable model,
`discovery.search`, and `resource.materialize` respectively. `content.inspect`'s dedicated Gemini
video/transcription workflow has no direct replacement. Custom permission allowlists and plugin lists
must drop the retired names. The Discord message cache, ingress indexer and shared discovery path remain;
only the old search callable's first-search history backfill is removed.

Config v3 rejects `tools.inspect`, legacy web/recall spellings, flat decision thresholds, and the five
native YAML deployment settings. V1/v2 input parsing remains supported. Follow
[the v3 migration instructions](docs/core-config-migrations.md#retired-tools-and-v3-configuration-fields)
before changing the config version, especially the one-time native settings import. Existing deployment
records are retained; fresh v3 records use the existing defaults. No persisted schema, table, blob,
or history is deleted by this change.

### Batch retirement

The `batch` tool and tool-call expansion API are removed. Ordinary model-issued calls run concurrently
in received-order groups. Core classifies each call by tool name, ignoring an `mcp__lilac__` prefix:
`read`, `read_file`, `read_video`, `grep`, `glob`, `fuzzy_search`, and `model_catalog` are read-only; `write`,
`write_file`, `edit`, `edit_file`, `patch`, and `apply_patch` are exclusive; every other call, including
Bash, is side-effecting. Adjacent read-only calls share a group, adjacent side-effecting calls share a
group, and each exclusive call runs alone. Each group waits for the preceding group to finish. Adjacent
Bash calls may race. The Claude MCP bridge receives calls one at a time and queues them in receipt order.
When a group finishes, it starts calls from the head of the queue until the next call cannot join that
group. A new call joins a running group only when its class matches, the class is not exclusive, and no
call is waiting ahead of it. Claude owns when it submits those requests. Existing
`tools.batch.maxCalls`, `supportsBatch`, and `editTargets` fields remain accepted for
configuration/plugin compatibility but no longer control execution. Remove them from maintained
configurations and plugins. Old transcripts remain replayable; a newly attempted
`batch` call receives the ordinary unknown-tool error.

### Skill read tool replacement

`skills.read` replaces `skills.brief` and `skills.full`; both old callables are removed without aliases.
Update scripts, prompt tool maps, and explicit callable allowlists to use `skills.read`. The generated
config and both versioned parsers' default allowlists use the replacement callable. Existing explicit
allowlists are not rewritten.

The new tool accepts `name`, with no `maxChars` option. Its response fields are `path`, `length`,
`metadata`, and `content`, in that order. `content` is the complete raw `SKILL.md`, including frontmatter;
`length` counts its UTF-16 code units. The old body, truncation, and resource-listing fields are removed.
Bash output limits continue to apply. See [skill authoring](docs/skill-authoring.md) for discovery and
catalog behavior.

### Agent tool approval removal

Lilac executes available tools without an approval step. Per-tool `needsApproval` callbacks are no
longer evaluated, and agent options do not expose a `toolApproval` policy. Input validation, tool
availability rules, and cancellation still apply. Existing persisted approval message formats remain
readable; no stored-data or configuration version changes are needed.

### Image generation script interface

`generate.image` now accepts only `{ code: string }`, with JavaScript executed by Bun in the calling
CLI's cwd and Core's inherited container environment. Replace calls using `prompt`, `model`, `size`,
`aspectRatio`, `inputImages`, `maskImage`, or `outputDir` with scripts. The injected global `providers`
maps configured `openai`, `openrouter`, and `xai` connections to `{ baseURL, apiKey? }`. Tool discovery
advertises configured provider names; model choices and request examples live in the built-in
`image-generation` skill.

Successful execution collection returns `{ stdout, stderr, exitCode, truncated }` inside the existing
Level 2 Result envelope, including when a script exits nonzero. Callers must check `exitCode`. Scripts
own image decoding and file writes and should print saved paths. The former image path, MIME, model,
and warning result fields are removed. Each stream is capped at 40 Ki characters and configured image
provider keys are redacted. Scripts have a 10-minute limit and receive caller cancellation through
process termination. A failed or interrupted script is not automatically retried.

The callable now has native container execution authority and is removed from restricted-session
allowances. Trusted callers with permission to call it can execute arbitrary code and access the
container environment. There is no additional sandbox. `generate.video` keeps its existing contract.
No stored data or configuration version changes are needed. Rollback requires restoring old callers
alongside the old tool implementation.

### Level-2 Result, wire, and CLI clean break

Level-2 callable settlement is a clean break with no compatibility layer. Every external Level-2
callable must now return a `better-result` `Result`. The runtime accepts the full `better-result`
Result protocol structurally so Results from plugin-local dependency installations work across the
plugin boundary. Raw values and plain `{ status: ... }` wire-shaped objects without the full
protocol remain invalid. Existing external plugins must be updated and rebuilt before loading.
Expected failures are `Result.err(ServerToolFailure)` with `kind`, `code`, `message`, `retryable`,
and optional JSON `details`. Throws are defects, not expected failures, and are handled by the fatal
defect boundary rather than translated into plugin failures.

The `/call` wire response is exactly `{ status: "ok", value }` or
`{ status: "error", error }`, where `error` is the complete `ServerToolFailure`. There is no legacy
raw-success response or legacy failure-envelope decoding.

The `tools` CLI unwraps a successful wire response and writes the JSON value to stdout. A failure is
written as `{ "status": "error", "error": ServerToolFailure }` JSON to stderr, not stdout. Failure
exit codes are `1` internal, `2` usage, `3` denied, `4` not_found, `5` conflict, `6` unavailable,
`7` timeout, and `8` cancelled. Successful calls exit `0`.

This settlement change does not reinterpret report or diagnostic payloads. A callable that
successfully produces a report remains `Result.ok(report)` even when the report records warnings,
validation findings, unhealthy state, or another negative conclusion. `Result.err` means the
callable itself failed to complete as expected.

### Native SSH remote runner

Core no longer runs JavaScript on SSH hosts. It uploads the Rust `lilac-remote` binary for the host's
platform and runs remote commands and file tools through it. Remote hosts no longer need `bun`,
`node`, `npx` or registry access.

- Core probes each host once per process with `uname -sm` and uploads the matching binary, about
  1 MB gzipped, to `${XDG_CACHE_HOME:-$HOME/.cache}/lilac/remote-runner/<sha256>/lilac-remote`.
  The old caches under `lilac/remote-runners` and `lilac/remote-fs-runner` are unused and can be
  deleted, as can the `@stanley2058/lilac-remote-fs-runner` package in remote npm or bun caches.
- Bundled targets are Linux, and macOS 11 or later, on x86_64 and aarch64. On other hosts, or where
  the binary cannot be installed or executed, `ssh.run` and remote `bash` use a shell fallback and
  file tools return an `ENOTSUP` failure. Unsupported results are retried after 10 minutes.
- Closing the call now stops the remote command. A timeout, an abort, Core exiting or a dropped
  connection kills the command's process group, and on Linux every process the runner adopted.
  Background processes a command starts and leaves running after it exits normally are unaffected.
- `LILAC_REMOTE_FS_RUNNER_COMMAND` and `LILAC_REMOTE_FS_RUNNER_PACKAGE` are removed and ignored.
- Remote fuzzy search walks the host and ranks with `fzf` instead of using an fff index, so it has no
  warm index, frecency or typo tolerance. `tools.fsBackend` no longer affects remote glob and grep.

The runner protocol is internal to each Core build and its bundled binaries; no configuration or
database migration is required. Rolling back restores the old runners, which redeploy themselves.

### Tool launcher build artifacts

Built tool installations now include `tools-build-id` and `tools-build-info.json` beside
`tools` and `tools-worker`. Install all four artifacts together. The launcher and worker
read the shared ID at startup; a missing or malformed ID prevents startup. The ID remains
part of the invocation protocol. Socket names hash the installation path and worker ID
so separate installations cannot share a worker with different metadata.

Docker writes version metadata only in `/app/build/build-info.json` and links the tool
metadata file to it. Local tool builds write their metadata beside the executables.
Metadata changes no longer change the worker ID or require recompiling either executable.

## Native deployment upgrade

Native uses protocol version 1 with strict display and RPC codecs. Deploy Core and clients together
even when the protocol number stays unchanged. Browser projection caches are disposable and scoped
by installation and principal; canonical conversation history remains on the server. Reload external
conversation views after upgrading. Old standalone terminal binaries and their credential/cache files
are no longer used; run the container-local operator console and remove obsolete local files if unwanted.

Native schema migrations run automatically. The current schema is 8:

- Schema 1 establishes the native store. Record additions include deployment settings, DMs,
  temporary operator conversations, HTML previews, identity, and title-generation metadata.
- Schema 2 adds child agent streams. Completed older children are projected lazily from retained
  transcripts; original timing and phase events cannot be reconstructed.
- Schema 3 adds Web Push signing keys and per-browser subscriptions. Existing notification event
  choices are preserved; background push starts disabled.
- Schema 4 adds durable deferred-send groups. Existing records need no rewrite.
- Schema 5 adds optional initiating-device identity. Older inputs retain broadcast notifications.
- Schema 6 adds native questions and optional question-reply references. Existing records are retained.
- Schema 7 adds per-user model favorites, optional reasoning on threads/inputs, and child task/model
  display metadata. Existing aliases and old completion targets remain valid.
- Schema 8 adds web sessions, stored as token hashes with each browser's user agent and last use. See
  [Lilac sessions for Clerk sign-in](#lilac-sessions-for-clerk-sign-in).

Before moving customized native settings to config v3, start with v2 and verify the one-time import
of `titleModel`, `outputStreaming`, `oldMessageSelectionMaxAgeMs`, `storageRetentionMaxAgeMs`, and
`crossThreadSend` in Settings > Deployment. Existing deployment records win. Remove the YAML keys
only after verification; v3 rejects them. The import preserves YAML comments and does not rewrite it.
Fresh v3 deployments use the documented defaults in the configuration upgrade guide.

`dmContextMaxAgeMs` is replaced by `dmContextGapMs` (7,200,000 ms) and `dmTimestampGapMs`
(1,800,000 ms). The stored decoder drops the former setting and applies the new defaults; a custom
age cannot be translated to a pause length. Review both in Settings > Deployment. DMs are permanent;
older builds do not enforce that property, so restore a pre-upgrade backup before rollback.

Update caller integrations as follows:

- Replace `suppressRun` with `triggerRun` on `surface.messages.send`. Its default is false;
  use true only to request destination execution. Heartbeat remains notification-only.
- Replace `config.readStreaming` / `config.setStreaming` with `config.readDeployment` /
  `config.setDeployment` and use the revision returned by the read when saving.
- `question` defaults to deferred and returns an accepted call ID. Explicit sync returns the
  mode/status/call ID plus answers. Update callers expecting only `{ answers }`. Native deferred
  questions survive restart; sync waits are interrupted. Discord pending calls are interrupted.
- `notifications.presence` accepts `clientId` and optional `threadId`, independently of push endpoints.
- Use the shared `streams.*` display APIs for child inspection. Current streams include redacted
  activity details and available reasoning; old transcript-only views omitted those details.

Native question replies use ordinary input submission with `questionReply`; acceptance and resolution
commit atomically. Question-store initialization retains old Discord calls/tokens and assigns sync
mode to those rows. For current notification, question, DM, and reference behavior, see the native
operating guide instead of inferring behavior from the schema that first introduced a feature.

### Native schema 4: deferred surface sends

A default native send returns a queued acknowledgment without a visible message reference. Groups
retain first-send order per destination and become visible after the sender settles and the destination
has no active or pending input. Pending attachments retain their bytes. Startup reconciles groups;
retries do not duplicate delivered messages. Deleting the destination removes its groups, while a
history-generation change or lost write access discards them at delivery checks. There is no expiry
or operation-status API. Avoid resending an accepted message while it waits for delivery.

### Native output recovery frontier

Native runs add an optional `nativeOutput` field to version-1 agent-run WAL checkpoints. It stores
`ordinal`, the last native output publication covered by that checkpoint, and `position`, the display
ordering boundary. Existing checkpoints without this field remain valid. Non-native runs omit it.
The checkpoint writer waits for the captured durable publication barrier before writing the field with
canonical history. A failed publication retains the earlier checkpoint or accepted input.

The new fixed `evt.native.output` topic uses nonexpiring managed durable delivery. Its internal events
carry a publication ordinal separate from their original display position. Native recovery publishes a
reset through the saved ordinal, retaining the checkpointed projection prefix and removing abandoned
output. Recovery from accepted work without a checkpoint retains no prior output. Private native
projection provenance supports this rollback and never enters client payloads. Coalesced text parts
record an optional `segments` list on that provenance so rollback trims appended text accurately.
Existing stored turn records decode unchanged with no schema or protocol migration; downgrading to a
build without `segments` support requires restoring a pre-upgrade native database because older strict
turn decoders reject the new field.

Drain native runs before downgrading to a build without this contract. Older strict WAL readers may
reject native checkpoints containing the new field and restart from accepted input. At-least-once
model/tool execution remains unchanged; the frontier does not make external effects exactly once.

Active-response attachments share the output publication frontier. Drain native work before rollback;
older builds reject newer output event variants. Keep native state, transcripts, blobs, accepted requests,
and retained output events together. Historical standalone messages without a known request remain
unlinked; startup only restores links it can prove from retained native inputs.

### Skip reply preview resets

On a successful `skip_reply`, Core sends `discardPreview: true` on `evt.agent.output.text.reset`
to withdraw the Discord preview. A native `evt.native.output` step reset can carry `textOnly: true`
to clear the draft and keep the working activity. Older strict decoders reject both new fields.
Drain active turns and upgrade the Discord relay and native projection consumer before restarting
the runner that publishes these events. Existing reset events without the fields remain readable.

Before rollback, let the upgraded consumers finish pending resets and stop the producers. Restore
the matching pre-upgrade Redis and database backups together if an older consumer would replay
retained reset events carrying either field.

### Subagent steers in native output

`evt.native.output` adds an `input` payload. Core publishes it when a subagent run takes a steer or
follow-up mid-response, and the native projection shows it as a steer in the subagent panel. Older
strict decoders reject the new payload type, so drain native work and upgrade the projection consumer
with the runner. Opening an ended subagent panel also inserts the steers its stored stream lacks from
the saved transcript, rewriting that stream once. Native schema versions are unchanged. Before rollback,
stop producers and restore matching Redis backups if an older consumer would replay retained `input`
events.

### Activity text on demand and per-exchange subagent turns

Display activity parts gain an optional `omitted` field, and `streams.activity` returns the text it
names. Core leaves tool output, and thinking text past its first 256 characters, out of replay
windows, deltas, hydration and turn pages. Stored turns keep the full text. Older strict clients reject the new
field, so deploy Core, web and TUI together and reload open tabs. The client cache projection version
moves to 3, which discards cached rows that still hold the full text.

Subagent streams now store one turn per exchange; the run's own turn holds the last one. Opening an
ended subagent's panel splits a stream stored as one turn, once. Native schema versions are unchanged.
An older Core reads only the run's own turn, so after rollback a split stream shows only its last
exchange. Restore the pre-upgrade native database to keep earlier exchanges visible in older builds.

### Native computer viewer through Core

`computer.read.desktop.url` can now be a root-relative `/computer.html?...` URL. Native web resolves
it against the Core origin and uses the dedicated authenticated `/api/computer/socket` lane. Core
connects to the computer-use gateway's new bearer-authenticated `/viewer/socket` endpoint with a
canonical session hash and desktop generation. Deploy Core/web and gateway together and reload
existing browser clients. There is no stored-data migration or runner rebuild requirement. Direct
`provision` viewer URLs are unchanged.

When upgrading from before the original viewer integration, also rebuild the gateway and runner
images and reprovision existing desktops. The later Core-proxy change alone does not require a runner
rebuild. Direct provision viewer URLs retain their contract.

## Storage cutovers and recovery

### Core unified blob storage clean break

Core now stores managed opaque bytes through `packages/blob-storage`. Current Redis messages and Core
databases carry versioned `BlobHandleV1` or `BlobRefV1` values, not `dataBase64`, data URLs, SQLite byte
columns, or private domain-owned content paths. Local and S3-compatible adapters share the same
adapter-neutral references. Tool-result encryption and domain retention metadata remain owned by their
domains.

This transition is offline and fail-closed. Runtime startup does not read or rewrite legacy blob state.
The legacy migration tools were removed after commit `f2c90667`, the last commit containing them.
Older deployments must first check out `f2c90667`, stop Core, back up its data, and run the command
below from that checkout. Complete the migration before upgrading to the current release:

```sh
bun run migrate:blob-storage -- --config /path/to/core-config.yaml --data-dir /path/to/data
```

If Core sets `SQLITE_URL`, run the migration with the same environment value. The command resolves
`SQLITE_URL` from its working directory exactly as Core does. Without `SQLITE_URL`, it migrates
`<data-dir>/data.sqlite3`.

Use `--dry-run` for a read-only preflight. The normal command preflights and then applies in one
invocation. It accepts only supported legacy schemas, verifies every copied object's SHA-256 and byte
length, rewrites each database only after its required objects exist, and removes replaced legacy byte
columns and files. The offline command emits transcript schema 6 and workflow schema 26; current Core
then applies transcript schemas 7 through 15 and workflow schemas 27 through 29 during startup. Databases below
those blob baselines, including partially migrated legacy databases, stop startup with the migration command.

The migration copies durable transcript, projection, lineage, and workflow artifact content. It discards
rebuildable Discord downloads, Anthropic fallback media, and legacy tool-result artifacts. It does not
translate queued Redis requests, output events, pending entries, consumer groups, or dead-letter
payloads. Drain accepted work before cutover when it must finish. Export any required legacy Redis
evidence, then remove the inert old versioned namespaces separately.

The operator-approved graceful-restart exception is narrower and explicit. The offline command discards
one exact, valid snapshot v1, v2, v3, or v4 instead of preserving it. Graceful snapshots contain live
process recovery state whose inline provider bytes have no safe owner after the singleton row is consumed;
adding another durable ownership subsystem is outside this clean break. Stop and drain Core before cutover.
`--dry-run` reports the planned graceful snapshot discard without deleting it. Malformed rows, corrupt v5
rows, future versions, and drifted table layouts remain blockers and are never classified for discard.

The operation is transactional per database, not across the object store and every database. If apply
fails after mutation starts, keep Core stopped, restore the operator backup, and rerun. Do not point Core
at a partially copied local root, bucket, or prefix. Whole-store local-to-S3 or S3-to-local moves are also
offline: preserve object IDs, verify all durable references at the destination, then switch configuration.

Blob storage is configurable in v2 and v3. An omitted `blobStorage` field, including the universal projection of a
frozen v1 config, selects the local default under `DATA_DIR`. V2 and v3 can set a local root or select S3.
S3 credentials are names of environment variables in config; literal credentials are invalid.

Core now emits transient tool-result references as `resource://t1_<128-bit-id>`. Existing
`tool-result://<uuid>` references remain readable by Core until their ordinary TTL or eviction removes
them, so this URI change needs no persisted-data migration. Tool-result metadata, session scope,
encryption, quota accounting, and expiry remain separate from retained `resource://r1_` records.

### Workflow schema 27 and staged blob publication

Schema 27 adds `workflow_artifact_publications` to the existing workflow database. Its columns are
`object_id`, the primary key, `artifact_id`, `blob_ref_json`, and `created_at`. The JSON field retains the
expected complete `BlobRefV1` before a staged upload becomes durable. Existing schema-26 workflow data
and artifact references remain unchanged. Startup applies the additive migration automatically.
Databases below the schema-26 blob baseline require the existing offline migration.

BlobStore now supports staged reservations with finite cleanup deadlines. Adoption changes a completed
staged reservation to durable ready through a fenced metadata decision. Existing BlobHandleV1 and
BlobRefV1 formats and ordinary upload behavior stay unchanged. A new internal reservation decision file
coordinates adoption and expiry cleanup.

Core startup attempts a bounded batch of retained publication intents before starting workflow producers.
It logs recovery failures and continues; the existing maintenance cycle retries bounded batches and
duplicate-upload cleanup. Workflow staging has a ten-minute deadline. A failure before intent persistence
leaves staging data for expiry cleanup. A failure after adoption leaves a publication row that can
establish canonical ownership or finish deleting a duplicate.

Expiry or deletion of a staged upload with unfinished byte writes retains its reservation and expiry
index. Maintenance revisits that record to remove bytes from a delayed remote write. Only a producer
that confirms its byte writes finished can retire this cleanup ownership. Process loss or an ambiguous
network failure can therefore leave a small cleanup record indefinitely. Expiry scans advance through
retained records so they cannot prevent other objects from being cleaned up.

Older binaries reject workflow schema 27 and do not understand staged reservation fields or the adoption
decision file. Adopted objects retain staging metadata, so finishing pending publication rows and clearing
unfinished uploads does not make the current store backward-compatible. There is no automatic downgrade.
Rollback requires a coordinated pre-upgrade backup of Core's databases and managed blob storage, or a
separately reviewed downgrade. Stop producers before rollback and restore the backup's databases and
managed blob storage together.

Before any rollback that reuses current storage, resolve pending publications and outstanding backend
writes. Retained unfinished-write records cannot be removed merely because their deadline passed;
elapsed time alone does not prove a remote write has stopped. Existing untracked durable blobs from
earlier versions cannot be identified safely by this migration and are not deleted automatically.

A process interrupted immediately after a delayed backend decision write can leave an inert metadata
file after deletion. It cannot resurrect readable content or a durable blob reference. Completed calls
clean that file; removing every such interrupted marker would require a separate backend storage change.

### Agent-requested provider options in workflow records

Workflow `agent()` operation inputs and dispatch policies may carry an `options` object: the provider
options an agent requested for `agent()`, `subagent_delegate`, or `orchestrate send`. The schema
version does not change, and existing records decode unchanged. Older builds decode both records with
strict codecs, so they reject any operation or policy written with `options` and cannot recover or
follow up the run that owns it. Before rolling back, let subagent and workflow runs started with
options finish or cancel them, or restore the pre-upgrade workflow database.

### Workflow schema 29: runs by origin user

Core upgrades workflow schema 28 to 29 online. It adds an index on
`(origin_client, origin_user_id, created_at DESC, run_id DESC)` so `context list` can page the
runs one surface user started. Existing records are unchanged. Older builds reject schema 29; restore
the pre-upgrade workflow database to roll back.

### Workflow schema 28: cancellation intent and atomic waits

Core upgrades workflow schema 27 to 28 online. It adds the run-claim index on
`(state, claimed_at, run_id)` and a wait-deadline index. Due waits use separate due-time
and deadline scans. Existing run and wait records retain their values.

Cancelled operations retain an interrupt intent in `workflow_cancellation_outbox` in the
same transaction as cancellation. The engine retries publication with a UUID derived from the stored
delivery key and removes the original key after successful publication; see
[UUID delivery compatibility](#uuid-request-delivery-identities). Operations and their waits
now commit together, so recovery cannot observe a newly journaled wait operation without
its wait. Existing incomplete pairs are repaired during replay.

Back up the workflow database before upgrading. Older builds reject schema 28. Drain
workflows and cancellation intents before restoring the pre-upgrade database for rollback.

### Redis managed event delivery v2

Durable event-bus subscriptions use new transport-owned physical consumer-group names and create missing
groups at the current stream end. Existing unversioned groups, pending entries, and stream entries are not
replayed or migrated. They remain in Redis until an operator deliberately removes the old groups or data;
the v2 runtime never treats them as managed work.

The v2 delivery path stores lease, attempt, retry, and terminalization metadata in a separate versioned
Redis namespace. Existing v1 and v2 dead-letter records remain under their old keys and are not readable
through the v3 record codec. New encrypted records use the `:v3:` dead-letter namespace and are finalized
atomically with source acknowledgement. Deployments that need old event or dead-letter evidence must
export it before switching versions.

Durable subscriptions no longer accept a start offset and always handle only entries added after their v2
physical group is created. Publisher-supplied approximate `MAXLEN` retention is removed. Expiring output
streams remain tail-only, and supported trimming preserves all managed pending frontiers.

<a id="core-transcript-database-schemas-1-9"></a>

### Transcript storage

Current `agent-transcripts.db` uses schema 15. Schemas below the managed-blob baseline of 6 require
the offline command above. Startup applies supported later migrations in a transaction and validates
foreign keys. These migrations retain canonical history and add resource/ownership references,
deferred-tool snapshots, deleted-output aliases, native retention, and image-preview metadata.

Native ownership in schemas 12/13 prevents global transcript pruning from deleting native history
behind the surface. Rewind, deletion, and configured native retention release those references.
Schema 14 adds nullable image-preview metadata; originals and resource IDs remain unchanged, and
missing previews regenerate on demand. Schema 15 adds Discord skip decisions keyed by channel and
user message. Restore a pre-upgrade backup for older binaries.

Prefix-lineage tool snapshots replace the old session-wide `session_loaded_tools` union. That table
is dropped because its selection cannot be assigned to a branch safely. Existing descendants inherit
the newest reachable snapshot or start with no deferred selections. Deleted output aliases keep their
request identity for lineage validation but are excluded from live output and recovery targets;
previously removed aliases cannot be reconstructed.

Claude continuation bindings are reverified against retained canonical transcripts and lineage.
Unverifiable bindings are retired and continuation starts fresh. Existing transcripts do not acquire
guessed bindings. Corrupt historical rows can block migration rather than receive invented digests.

Startup creates three retention indexes when missing: `idx_request_transcripts_updated`,
`idx_request_transcripts_checkpoint_candidates`, and `idx_surface_message_to_request_deleted`. They
leave schema 14 unchanged, and older builds ignore them. The first start on a large database spends
time building them. Retention pruning now runs in its own transaction after each save, so a pruning
failure logs `transcript retention prune failed` and keeps the saved transcript. To restore an exact
pre-upgrade schema, drop the three indexes; an older binary does not need that.

### Native turn transcripts

A native primary run now saves only its own turn: its input message, any steering, generated context,
and the response. Earlier rows held the run's whole context, so a thread's storage grew with the square
of its turn count. Core rebuilds a native thread's context by joining the rows of its canonical turns,
which native retention already keeps. A compaction checkpoint, and a run that compacted before failing,
still save the full compacted context, and the rebuild starts there. Schema 14 is unchanged.

Existing rows need no migration. A row that does not start with its own turn's input message is read as
full context, as before, so a thread can mix old and new rows. Rollback is not seamless: an older
build reads a new row as the run's whole context, so it sees only the latest turn of a thread that
gained new rows. Restore the pre-upgrade transcript and native databases together to keep that
history across a rollback.

### Accepted work and agent-run checkpoints

Core adds `agent_run_wal_metadata`, `agent_run_wal_events`, and `agent_run_wal_heads` to
`request-delivery.db`. The request-delivery record remains the durable admission queue. The WAL stores
replaceable execution progress for every primary and subagent run admitted through the Core bus runner.
Existing accepted records have no WAL head and recover from their original accepted messages.

This recovery contract is at-least-once. A crash may repeat model calls, tool calls, controls, workflow
dispatches, external effects, or terminal output. Core records a terminal run after it initiates the
terminal surface write. Surface delivery after that point is best effort, and recovery does not recreate
the same Discord or GitHub message.

Checkpoint writes run in a serialized, latest-pending-wins background worker and do not delay later model
or tool work. A failed write keeps the last committed checkpoint. A corrupt run payload deletes that
run's journal progress. An incompatible journal contract recreates only the journal-owned tables. None of
these cases deletes or rewrites accepted request records or blocks startup or new admission. If journal
storage remains unavailable after a reset attempt, Core disables journaling for that boot and continues
from accepted work.

The former runtime graceful-restart snapshot subsystem is removed. Runtime startup does not open,
import, migrate, or delete `graceful-restart.db`; existing files remain inert. The offline unified blob
migration at `f2c90667` retains its frozen decoder only for that operator command.

Before the first upgrade, stop and drain Core and back up `request-delivery.db` when avoiding duplicate
effects matters. No graceful snapshot is imported. Work accepted by an older build may restart from its
original messages if it has no agent-run WAL head.

`discord-search.db` now records URL-free Discord attachment identity metadata in
`discord_search_message_attachments` and an attachment fingerprint on `discord_search_messages`.
Existing rows retain an unknown attachment fingerprint and are not backfilled. Newly indexed or updated
messages record known empty or populated attachment state; attachment bytes and signed Discord CDN URLs
are not persisted.

Discord attachment cache references now interpret `blob_expires_at IS NULL` as durable when the other
reference fields and `blob_cached_at` form a valid cache entry. No table rewrite or backfill runs. A
finite `surface.discord.attachmentCache.ttl` still rejects a durable entry after its recorded cache time
crosses the configured lifetime, then clears that reference lazily when the attachment is next read.

### Agent-run checkpoint local MCP images

Version-1 agent-run checkpoints now accept an optional `mcpImages` array. Each entry identifies a tool
result content position and records its absolute local path, MIME type, byte length, SHA-256, and
optional filename. The corresponding stored message contains a text path marker, not inline bytes or
a managed blob reference. Only MCP `image` results successfully written by Core's existing local
materializer use this representation. Embedded MCP resources and ordinary binary `read` results keep
their existing behavior. Final transcript persistence still uses managed blobs for inline images.

Recovery reads each surviving local file and restores its inline image only when its length and hash
match. Missing, unreadable, or changed files become text notices without discarding the checkpoint.
The local files remain temporary and gain no new retention or cleanup policy.

Existing checkpoints without `mcpImages` decode unchanged. No database schema migration or old-image
migration runs. Older Core builds reject checkpoints containing the new field and can discard that run's
journal progress, then recover its original accepted work. Drain active runs before downgrading to avoid
that loss of progress and repeated work.

### Agent-run checkpoint deltas (journal schema 2)

Agent-run journal schema 2 writes each checkpoint as either a full snapshot or a delta. A delta keeps a
prefix of the preceding checkpoint's messages, appends the new ones, and repeats the small run
metadata. The `agent_run_wal_events` table gains a `delta` flag. `agent_run_wal_heads.checkpoint_json`
is no longer written; recovery rebuilds the latest checkpoint and its predecessor from the retained
snapshot and deltas. Core writes a fresh snapshot when a run's messages no longer share a prefix or
after 64 deltas, and keeps only the chains needed for the latest checkpoint and its predecessor.
Checkpoint writes no longer decode their own payload; recovery still validates every payload and
resets a run whose checkpoints do not decode.

Startup upgrades schema 1 in place. It adds the `delta` column, clears the duplicated head payloads,
and keeps every schema 1 checkpoint as a snapshot, so active runs recover their progress across the
upgrade. No accepted request records change.

Older builds treat schema 2 as an incompatible journal and recreate the journal tables. Their active
runs then restart from the original accepted messages. Drain active runs before downgrading to avoid
that loss of progress and the repeated work.

### Older workflow databases

Workflow source files survive the executable-state clean breaks. For installations predating the
current runtime `lilac-workflow-js-v4`, review source, save current definitions, and recreate triggers.
Legacy `workflows` / `workflow_tasks` tables are inert. Migration 18 removes pre-envelope dependent
runs/triggers/revisions; migration 20 archives bounded audit summaries, quarantines active work,
deactivates dispatches, and removes old executable identities. Migration 21 cancels nonterminal v20
work and active/paused triggers while preserving readable terminal records. Migration 23 archives
v3 summaries and removes v3 executable rows. None of these steps carries old approvals forward.

Current workflows use profile authority and resource bounds. Remove `capabilities`, approval metadata,
`maxRuntimeMemoryBytes`, and per-agent isolation/editing/tool/envelope options from old source. Use
`resources` and the current `agent()` options. Workflow programs run as plain Bun subprocesses with
determinism and protocol controls; systemd, Bubblewrap, cgroups, and user namespaces are no longer
required. Tool authority comes from the permission profile, not a workflow sandbox.

There is no workflow-wide wall-time limit. Child operations retain inactivity limits and cancellation
terminates the program. Replace `parallel(..., { concurrency })` with `parallel(promises)` for already
started work or `pipeline(..., { concurrency })` for bounded fan-out. Reply waits require the authenticated
originating Discord session. Remove `includeSensitiveResult`; terminal results are available through
the ordinary result path while sensitive inputs remain redacted.

Schema 22 retains completion materialization failures for retry. Schema 24 converts unreachable
live-parent deliveries to `orphaned`, clears fallback-card targets, and cancels unreachable active
chains at startup. Terminal results remain retained; orphaned does not mean delivered. Schema 25
persists permanent progress-delivery failures so restart does not repeat them until the target or
surface configuration changes. Retryable failures retain backoff. The schema-26 blob baseline and
schema-27 publication recovery are covered above.

### Shared cross-surface conversation memory

Conversation memory now indexes Discord and native threads in the shared conversation-thread tables
in the Discord search database. The first open without the `conversation_index_v2` marker drops and
recreates only those derived thread, summary, facet, FTS, and embedding tables. Retained Discord
messages, native records, conversation IDs, grants, resources, and canonical transcripts are unchanged.
Native runtime startup drops the obsolete `native_thread_summaries` table. No old summaries are copied.
The materializer rebuilds Discord groups, and native entries are projected from current retained turns.
The existing summarization worker regenerates quiet eligible threads and their embeddings. Recall is
incomplete until that refresh finishes; manual `conversation.thread.runSummarization` can trigger it.

Every conversation-memory result now includes `surface`, and native thread references are
`native:<threadId>`. Deploy Core and its tools together. Both agent origins can search and read all
retained native conversations, independent of native ownership and grants; Discord allowlists still
apply. Native UI read and write permissions remain unchanged. Derived native state is discarded when
its retained message content or history generation changes, including edits, rewinds, and deletion.
Model selection, titles, archiving, and grant changes preserve existing summaries. Downgrading requires
rebuilding the derived index for the older runtime; do not reuse cross-surface derived rows with an older binary.

### Conversation memory entries and DM context windows

A conversation thread can now hold several summary entries, one per distinct subject. Summary, facet,
and embedding rows are keyed by thread and entry ordinal. The first open without the
`conversation_index_v3` marker drops and recreates the derived thread, summary, facet, FTS, and
embedding tables, as the `conversation_index_v2` cutover did. No summaries are copied. Core then
rematerializes every Discord channel once in the background; the marker keeps that rebuild pending
across restarts until it finishes. Native threads are projected from retained turns on the first
refresh. Recall is incomplete until the summarization worker has regenerated every quiet eligible
thread and its embeddings. The worker handles `conversation.thread.summarization.batchSize` threads
every ten minutes; manual `conversation.thread.runSummarization` has no batch limit. Retained Discord messages,
native records, and canonical transcripts are unchanged.

Search and automatic recall return one result per entry. A result keeps its `threadId` and adds
`offset` when the entry's subject starts after the first message; pass it to
`conversation.thread.read`. Verbose results add `entryId`, which is the thread ID for the first entry
and `<threadId>#<ordinal>` for later ones. Metadata and reads list every entry under `entries` when a
thread has more than one. Entry ordinals are reassigned whenever a thread is summarized again.
Automatic recall records entry IDs, so a later turn can recall another subject of a thread it already
recalled. Transcripts written before this change recorded thread IDs, which exclude the first entry.

The permanent native DM is indexed as one conversation thread per context window, using the same
turn-timing gap rule and deployment DM context gap as the agent's context selection. Window IDs are
`native:<threadId>:<firstMessageId>`. A closed window is summarized once; only the open window is
rebuilt when the DM receives a message. `native:<threadId>` for a DM resolves to its newest window in
metadata and reads. Other native threads keep `native:<threadId>`. Changing the DM context gap
re-splits the DM on the next refresh. Downgrading requires rebuilding the derived index for the older
runtime.

### Discord relay records

The Discord surface store creates `discord_relay_messages`, `discord_relay_refs`, and `discord_relay_results` on first start. No
existing data changes. A native `orchestrate send` to a Discord ref writes a relay row before it
posts, and the Discord router links the consuming request's output messages to it. Relay messages carry
`raw.discord.relay` on adapter events and a `relay` object in their `LILAC_META` line. A rollback leaves
the tables unused: the older build treats a relay as ordinary bot output, so it no longer routes it, and
an admitted relay's stored surface projection keeps its relay metadata. Discord runs on the older build
cannot read the relaying native thread.

### Background jobs

Core creates `background-jobs.db` and the `background-jobs/` log directory on first start. No existing
data changes. Canonical transcripts can gain `job_event` generated messages. A build that predates
them reads one as ordinary tagged user text, so a rollback keeps working but shows the model those
messages without their generated marking. A rollback leaves the new database and logs unused, and any
job still running at that point is not reported or stopped by the older build. Older web clients show
a wake's native turn as an empty row, and an older build cannot parse an in-flight Discord wake's
request ID, so drain work before rolling back.

### Periodic job retention

Core now removes ended jobs and their output files every hour while job wakes are active,
using the existing retention period. Previously this ran only during restart reconciliation.
The job schema is unchanged. Export retained output before it reaches the retention limit;
deleted output cannot be recovered by downgrading.

### Background jobs move into bash

`bash` starts background jobs through new optional `background` (`await` or `service`) and `label`
fields, and its result adds an optional `job` summary. The `job` tool keeps only `list`, `read`, and
`stop`; a `start` call now fails input validation, and the updated descriptions point the agent to
`bash`. Existing jobs and their events are unchanged. `job` and background starts follow `bash` in
subagent permission profiles, so the built-in `restricted` profile and custom profiles that allow
`bash` gain them without a config change. Remove `bash` from a profile, or set its `execution` to
`false`, to keep background jobs from it. The built-in `restricted` defaults no longer list the
retired `batch` tool; a configured list that still names it is unaffected. Only `service` jobs wake an idle
session now. An `await` job lost in a restart reports to its recovered request or the session's next
run. Disabling `builtin-job` or `builtin-local-tools` in `plugins.disabled` removes both `job` and
`bash`'s `background` field.

GitHub requests, heartbeat runs, and restricted sessions can now start `await` jobs. Restricted
sessions and profiles with restricted execution run jobs in restricted Bash inside Core. The first
start of `background-jobs.db` without the widened platform check rebuilds the `background_jobs`
table in one transaction to accept `github` and `unknown` owners, keeping every row. Startup then
recreates the table's indexes.
An older build rejects any row with a `github` or `unknown` owner, running or ended, which breaks
`job list` and restart reconciliation. Roll back with the pre-upgrade `background-jobs.db`, or drain
work and delete those rows first.

## MCP and computer-use integration

### MCP subagent access defaults to disabled

Each server in `mcp-config.yaml` now accepts `allowSubagents`, a boolean that defaults to `false`.
The file remains `configVersion: 1`. Existing files still parse, but their MCP tools are no longer
available to subagents, including profiles with wildcard permissions.

Add `allowSubagents: true` to each server whose subagent access should continue, then reload it with
`mcp.reload` or restart Core. The server flag and the profile's Level 1 plugin/tool allowlists must all
permit access. A profile wildcard cannot override `false`. Primary-agent access is unchanged.
Leave computer-use disabled unless subagents should be able to operate their own desktops.

The restriction applies when Core assembles a run's toolset, including resumed runs. Saved catalog
selections cannot restore tools excluded from that toolset. Existing active toolsets retain their
snapshot; finish or interrupt those runs before relying on a changed policy. A failed reload retains
the previous server configuration, so check the reload outcome before starting new work.

Older builds reject server entries containing `allowSubagents`. Remove the field before downgrading;
the older build will again grant MCP access according to profile allowlists alone. This is a tool
access policy, not OS isolation from MCP endpoints for subagents with native host execution.

### MCP value source prefixes

Environment and file references in `mcp-config.yaml` accept an optional string `prefix`.
For example, `Authorization: { env: MCP_TOKEN, prefix: "Bearer " }` adds the authentication
scheme without storing it in the token. Prefixes are prepended verbatim after resolution,
including after whole-file trimming or JSON Pointer selection. The shared value-source format
also supports prefixes in stdio environment values and static OAuth client values.

The file remains `configVersion: 1`; existing configurations keep their behavior. Reload with
`mcp.reload` or restart Core after editing. Older builds reject references containing `prefix`;
remove the field and include the prefix in the referenced value before downgrading.

### MCP 2026-07-28 client and OAuth credentials

Core's configured MCP clients negotiate the stateless `2026-07-28` tool protocol and fall back to the
legacy initialization handshake. The MCP configuration contract remains version 1.

OAuth credential files remain version 1 and now accept optional issuer pins on stored tokens, client
information, and authorization-server information. Existing files need no rewrite and acquire the pin
on their next authorization flow. Before rolling back to an older Core build, back up and delete each
affected file under `DATA_DIR/secret/mcp-oauth`, or remove every `issuer` field from its stored tokens,
client information, and authorization-server information. Run `mcp.auth` again after the older build
starts.

### Computer-use gateway schema 1 and Core session header

The optional gateway creates its own SQLite database, defaulting to `/data/computer-use.sqlite`, with
`PRAGMA user_version=1`. This does not migrate Core's databases. The `runners` table stores session
hash, desktop generation, Docker container ID, Python runtime ID, reserved port, provisioning/ready/
terminating state, viewer password, idle timeout, and absolute expiry. Session, generation, and port
are unique. Runtime IDs distinguish a surviving interpreter from a restarted process. The database
uses WAL and full synchronous commits; its file permissions are 0600.

Startup rejects unknown schema versions or invalid records before admitting MCP calls. It retains only
unexpired ready records matched to usable owned Docker containers and removes owned outliers. It never
restores a missing desktop from metadata. Failed inspection retains unresolved reservations and fails
readiness. Keep the database volume and gateway ownership label together. Removing the volume alone
loses credentials and intent, and does not remove sibling runner containers. There is no downgrade path
for gateway schema 1; stop and explicitly terminate its runners before removing the integration.

Core's MCP configuration remains version 1. HTTP tool calls now reserve `x-lilac-session-hash` for a
SHA-256 digest of `lilac:mcp-session:v1`, a NUL separator, and the trusted UTF-8 canonical session ID.
Static configuration cannot supply this header. Initialization and discovery omit it; stdio is unchanged.
Existing HTTP servers may ignore the added header. An older Core build can discover this gateway but
cannot use its runner tools because it does not supply the required routing identity. Disable this MCP
server before rolling Core back. Bearer authentication still uses the existing static-header contract.

The runner's local newline-JSON protocol carries `info`, `health`, and `execute` requests through Docker
exec and a persistent Unix socket. It is private to the gateway/runner image pair. Deploy compatible
images together; replacing a runner always creates a new desktop generation and password. Existing
runners continue using their original image until termination or expiry.

See [computer-use operation](docs/computer-use.md) for rollout, retention, and verification commands.

## Prompt and heartbeat migration

No config version, wire schema, or database schema changes. Core seeds missing `prompts/HEARTBEAT.md`
and `prompts/heartbeat/WORK.md` from the built-in heartbeat skill. Existing files and legacy inbox/archive
notes remain unchanged. Ask the agent to use the heartbeat skill's migration reference to merge old
responsibilities and active prompt instructions, preserve destinations, and verify delivery. Startup
no longer creates empty legacy inbox/archive directories. The default destination remains optional in
configuration and is selected through conversation during setup; native is not required.

Trusted cross-surface agent capabilities now grant the configured native owner's existing thread access.
Native-origin runs retain their original principal. Restricted or unverified requests receive no owner
fallback, and other users' private DMs remain inaccessible. Heartbeat posts are notifications and do not
admit another agent turn in their destination. This is a deliberate authority-policy change, not a change
to human login or thread-sharing permissions. Deploy Core; web clients need no protocol upgrade.

## Tool-result artifact maintenance

Blob-backed tool-result artifacts now keep a process-local metadata index and schedule cleanup at the
next expiry. Startup still discards the previous process's encrypted artifacts because the encryption
key is ephemeral. No metadata format or blob-reference version changes. Maintenance checks metadata
and expiry without reading every artifact's content. Artifact reads still authenticate their content.
Deploy the tool-results package with Core. Rollback requires no data conversion.

<a id="github-webhook-delivery-identity-and-bounded-media-failures"></a>

### UUID request delivery identities

The request payload's `requestDeliveryId` must remain a UUID. `request_id` is a separate correlation
header and can contain strings such as `github:...` or workflow request names. Two Core producers had
emitted text keys into the UUID field: GitHub's `github-delivery:<hash>:<operation>` and workflow
cancellation's `workflow-cancel:<request_id>:<dispatch_epoch>`. The durable prepared-envelope validator
rejected them before transport. A GitHub handler could recognize a trigger, add then remove its eyes
acknowledgement, and publish no request. A cancellation intent remained pending and failed again on
later engine ticks.

Core now derives a UUIDv8 by hashing the UTF-8 JSON array `[namespace, ...identity]` with SHA-256,
taking the first 128 bits, and setting the UUID version/variant bits. The exact mappings are:

| Producer | Mapping |
| --- | --- |
| GitHub mention, review, replacement review | `["github-delivery", X-GitHub-Delivery, "prompt"]` |
| GitHub replacement interrupt | `["github-delivery", X-GitHub-Delivery, "interrupt"]` |
| Workflow cancellation with a non-UUID stored key | `["workflow-cancel", original delivery_id]` |
| Workflow cancellation with an already-valid UUID key | Preserve that UUID exactly |

GitHub requests without a nonempty delivery header retain generated UUIDs. Different delivery/operation
tuples and cancellation keys, including different dispatch epochs, derive separate identities. UUID
validation, actor permissions, correlation headers and transport fencing are unchanged.

The workflow schema-28 trigger still stores its original text key. The engine normalizes at the wire
boundary and calls completion/deletion with the **original stored key**, only after durable publication
returns success. Existing persisted legacy intents therefore work without a new schema version, SQL
migration or data rewrite. Already-admitted valid request records retain their identities. The rejected
non-UUID producer envelopes never reached durable preparation, so they have no admitted records to
convert. Deploy the updated Core normally. Rolling back the producer fix reintroduces rejection for
pending legacy cancellation keys.

Cancellation's request ID, session, queue, empty messages and cancel flags remain fixed across attempts.
An acquisition/publication failure leaves the intent pending and its prepared envelope reusable across
engine/store restart. If publication was recorded but confirmation/completion did not finish, retry
uses the same UUID, observes the recorded publication, and completes the original key without appending
another request. These are the existing coordinator/receipt semantics, within retained delivery state;
this change adds no recovery worker or queue and does not promise retries after arbitrary corruption or
terminal contract failures. Interrupt publication is not proof that an agent has already stopped.

Prepared-envelope conflict checks remain strict. A GitHub redelivery rebuilding changed issue/review
context after a failed claim can conflict with its unpublished prepared envelope. This repair leaves
that recovery policy unchanged. Prompt/interrupt replacement publication also remains nontransactional;
this repair does not add cross-command recovery guarantees.

### GitHub acknowledgements and bounded media failures

A webhook HTTP acknowledgement precedes GitHub API work. Handler failures are logged and remain
eligible for redelivery. Known contract errors contribute diagnostic detail through the existing
bounded redactor; payloads and arbitrary nested causes are not logged.

Byte reads use an internal `MEDIA_TOO_LARGE` tag. Remote byte-read failures may include an
internal `errorCode` with that value, so Core can present size guidance without matching error text.
Model-facing read error codes are unchanged; oversized media returns `UNKNOWN`.

SSH multiplexing uses private temporary control sockets with a 60-second idle lifetime.

### GitHub redelivery receipts

Core adds `request_delivery_receipts` to `request-delivery.db`. Each row holds a published request's
`request_delivery_id` and its publication time. The store writes the row in the transaction that
records the request's publication or acceptance. Maintenance deletes rows older than 7 days.
GitHub lets users redeliver a webhook for 3 days, and the extra days absorb clock skew and late
maintenance.

The webhook server previously deduplicated `X-GitHub-Delivery` in memory for 10 minutes, and
maintenance deletes a delivery record once its request completes. A redelivery after a restart
therefore ran the agent again. The server now also answers `{ ok: true, deduped: true }` without
handling a delivery whose derived `prompt` request ID has a receipt. Deliveries that publish no
request, such as workflow action replies, keep the in-memory check only.

Delivery stays at least once. A crash before the request is prepared leaves no record and no
receipt, so a redelivery runs it. A crash after the Redis append but before the local receipt leaves
a prepared record; startup recovery or a redelivery republishes it under the same request ID, Redis
returns the existing entry, and the receipt is written then. A crash after the receipt leaves both
the record and the receipt, and the request runs once. The agent run itself keeps the
at-least-once recovery contract described in
[Accepted work and agent-run checkpoints](#accepted-work-and-agent-run-checkpoints).
A pull-request replacement whose interrupt was not published before a crash is not resent, because
its redelivery is deduplicated.

Core creates the table and its index at startup. Existing records get no receipt, so a request
published by an older build is still deduplicated only while its delivery record exists. Older
builds ignore the table; it can be left in place on rollback.

## Redis subscription owner leases and reaping

Managed Redis subscriptions now register an owner key per process and subscription incarnation under
`<stream>:subscription-owner:*`, plus an index at `<stream>:subscription-owners:v1`. Owners renew every
10 seconds with a 60-second TTL. An expired ephemeral owner cannot renew or resume its subscription.
Durable subscriptions register their owner again after expiry. A Redis script checks expiry and destroys abandoned ephemeral groups
atomically. Managed-delivery state is cleared afterwards, outside the script. Durable groups remain;
only consumers with no pending entries are deleted. Pending deliveries keep their existing recovery
policy. Reaping runs while a subscription to that stream is active.

Deploy the new Core normally. Groups left by older builds have no owner registration and require
manual inspection and cleanup. Older builds ignore these additive keys. Stop new subscribers before
rolling back; expired registrations can be removed after their groups have been checked.

## Bundled model catalog data asset

The bundled models.dev fallback is now committed JSON, decoded through the existing typed catalog
schema when a catalog cache is seeded. Docker builds use these committed bytes and no longer fetch
models.dev. Refresh the snapshot explicitly with `bun run codegen:model-catalog`, review the JSON
change, and commit it. `bun run build:model-catalog` remains an alias for that command.

The SQLite catalog cache keeps schema version 1 and its existing daily refresh policy. Existing
caches and deployments need no data rewrite. Deployments can roll back without migrating the cache.

## Native client cache projection and receipt correlation

Cache keys now use projection version 2 alongside the installation, principal and protocol version.
The shared client selects the effective key version, preserving the version 1 scope input shape used
by existing callers. Version 1 cache keys are no longer read, so blank placeholders cached by older
bundles are discarded. No native database or cache data conversion is required.

Input receipts and input events now include an optional `commandId`. Updated clients accept receipts
without it from older servers. When present, the client matches it to a pending command in the same
thread and settles an uncertain send without resubmitting it. Command IDs and admission identities
retain their existing meaning. Deploy the updated protocol package with Core and the shared client.

Turn pages can include an optional `fragment` on a chunk for a part larger than the page byte budget.
Its `offset` and `total` count UTF-16 code units in the serialized part, and `json` carries the fragment.
The chunk's `part` is an empty text placeholder until reconstruction finishes. Existing cursor forms
remain accepted; fragment cursors add a fourth offset segment when the offset is nonzero. Updated
clients reassemble and validate the full part before display. Cache checkpoints retain the beginning of an incomplete part so reloads
can replay its fragments. Deploy Core and clients together before opening oversized structured parts.
Core sends fragments to every client. Older bundles cannot reconstruct them and may display and cache
blank placeholders, so deploy the updated clients with Core. Incomplete parts resume from the
three-segment start cursor. Part-boundary cursors also use three segments, which older Core builds
accept after rollback. Four-segment cursors remain accepted by updated Core, including a zero offset.
Rollback clients and Core together. Cached threads and slots move to version 2 projection keys, so
older bundles' replay rows are discarded. Drafts, bootstrap snapshots and catalogs keep the unchanged
version 1 scope key, so unsent drafts survive the upgrade.

Replay changes containing messages over the 128-part wire limit now force a bounded replay window.
The window exposes remaining parts through its parts cursor. Canonical stored turns remain complete.
Change rows written by older Core may hold unbounded messages that fail to decode; a sync over such a
row also falls back to the bounded window, so no database rewrite is required.

The file editor now accepts UTF-8 documents up to 256 KiB. This leaves room for JSON escaping and RPC
metadata inside the 2 MiB HTTP and WebSocket limits. Larger files remain readable through resource tools.

## Client compatibility release baseline

The previous-release client decode and cache projection schemas are now frozen in
`packages/client-protocol/compat/previous-release`. This adds tests only and requires
no data migration. See [Client wire compatibility](DEVELOPMENT.md#client-wire-compatibility)
for the release refresh process and the required protocol/projection bump and
migration entry when deliberately breaking old clients or cached projections.

### Anthropic thinking recovery checkpoints

Agent-run snapshots and deltas accept optional `anthropicThinkingRepaired`. A true value records
that the run consumed its signature-mismatch repair retry. It survives compaction and restart;
older checkpoints without the field start with the retry available. Repair writes keep user messages and assistant text, discarding assistant reasoning, attachments,
and tool exchanges.

Drain active runs before downgrading. Older strict checkpoint readers may reject the new field
and resume from accepted input instead of the repaired checkpoint.
