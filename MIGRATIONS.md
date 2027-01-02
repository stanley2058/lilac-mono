# Upgrade and rollback reference

Read this before changing deployed binaries or stored-data formats. Configuration-file conversions are
in [Core configuration upgrades](docs/core-config-migrations.md); native setup is in
[Native surface](docs/native-surface.md). After a release that changes a stored data contract, move the
[upgrade test's pinned release](DEVELOPMENT.md#end-to-end-agent-scenarios) to it.

This file covers upgrades from release `build-36f8bfddc577-46383573740-1` (2026-11-30) or later. An older
installation must run that release first; see
[Upgrades from before 2026-11-30](#upgrades-from-before-2026-11-30-breaking). Follow that release's copy of
this file, then the entries below:

```sh
git show build-36f8bfddc577-46383573740-1:MIGRATIONS.md
```

## Plan the cutover

1. Identify the installed build, config version, and database schema versions. Configuration,
   native protocol, and SQLite schema versions are independent.
2. Drain work when repeated external effects would be harmful, then stop Core and other producers.
   Recovery is at least once; a backup cannot undo a tool's external effects.
3. Back up Core databases, managed blob storage, and required Redis state as one consistent set.
   Use a coordinated shutdown or consistent SQLite backup; copying a live database without its WAL
   can lose accepted work. Preserve configuration and credential files privately.
4. If the installation is older than release `build-36f8bfddc577-46383573740-1`, start that release once
   with the data before you start current Core. If transcript storage also predates schema 6 or workflow
   storage predates schema 26, run the [offline blob migration](#core-unified-blob-storage-clean-break)
   before that. Later schema migrations run at startup.
5. Apply configuration and caller conversions. Upgrade Core, tools, web, TUI, shared clients, and the
   optional computer gateway together, even when the protocol number is unchanged, because their strict
   codecs reject unknown fields. Reload old browser tabs.
6. Verify startup health, a new request, retained history, resource reads, and configured integrations.
   Verify native deployment settings and subagent authority after adopting v3.

## Roll back

Restore the matching pre-upgrade databases, managed blob storage, and Redis state together, with
producers stopped. There is no automatic downgrade. Never remove migration markers to force an older
binary to open current data. Drain active runs, workflows, and jobs first: older strict decoders can
reject newer checkpoints, events, and records even when the schema version matches.

| Store                                      | Current version                | Older builds                                                              |
| ------------------------------------------ | ------------------------------ | ------------------------------------------------------------------------- |
| Workflow database                          | 30                             | Reject it                                                                 |
| `agent-transcripts.db`                     | 15                             | Reject it, unless they support schema 15                                  |
| `native-surface.db`                        | 8                              | Reject it                                                                 |
| Agent-run journal in `request-delivery.db` | 2                              | Recreate the journal and restart active runs from their accepted messages |
| Computer-use gateway SQLite                | 1                              | Have no gateway store                                                     |
| Conversation-memory index                  | `conversation_index_v3` marker | Need the derived index rebuilt                                            |

Recovery is at least once. A restart can repeat model calls, tool calls, external effects, or terminal
output.

## Changes

### Interrupted work and request mode

Core creates `conversation_disruptions` in `request-delivery.db` at startup. The table stores unread
facts by conversation and event key. After a model step consumes them, only the keys and read times
remain until retention cleanup. Older versions ignore the table. No offline migration is required.

Accepted work can include `safetyMode`. Core saves the resolved mode before running the model or
tools. On recovery, older non-native requests without a mode default to restricted. Native requests
can use validated conversation authority. Missing or invalid identity still restricts the request.
Restricted primary Bash runs discard workspace mutations. The shared conversation policy is unchanged.

A stored workflow completion target for a subagent can include its selected `model`. Older targets
use the existing model selection rules. Older readers can reject either new field. Drain accepted
work and active delegations before downgrading, or restore the coordinated pre-upgrade backup.

### Progress of interrupted turns

Run checkpoints can now store `lastProgressAt`, the time of the last confirmed progress in milliseconds
since the Unix epoch. Core uses the checkpoint write time for older checkpoints, and the original input
time when no checkpoint exists. A restart or a retry does not renew the 24-hour limit for interrupted
interactive work. Older builds reject checkpoints with the new field and can repeat the accepted request.
Let active runs finish before a rollback.

### Scheduled wake recovery

The optional `retry` field in `schedules.pending_run_json` tracks the original attempt time, attempt count
and next retry time. A null retry time means that the last attempt started. Existing rows keep their
wake ID and due time. When a sent wake has no recorded attempt time, Core uses its due time to bound
uncertain retries. Native input records and the bus request's `raw` object can include `scheduledWake`
with the original schedule ID, due time, prompt time, deadline and interval where known. An older queued
input cannot recover a deadline it never stored. Discovery uses the heartbeat session and idle policy.
No SQL migration is required. Restore the pre-upgrade backup for rollback because older strict readers
reject the new schedule and native fields.

### Discord relay attribution

Core adds a nullable `post_hash` column to `discord_relay_messages` in `discord-surface.db`.
For new relays it stores a fingerprint of the outgoing text and reply target. When Discord omits the
nonce and Core lost the send response, a unique match can restore the author in history. Older rows
still need a message ID or nonce. Older versions ignore the extra column on rollback.

### Subagent depth

All configuration versions accept `agent.subagents.maxDepth` above 2. The default stays at 2.
Before rolling back, lower a higher setting to 2 and drain active delegations. Older builds reject
stored workflow completion targets with a depth above 64. If a run reached that depth, restore
the pre-upgrade backup for rollback.

### Native linked files

Native text events can now include `linkedUploadIds`, and the native turn projection can store
`linkedUploads` on each message and `completedRun` for ordered replay. Staged uploads can store
`pendingOutput` with the destination turn ID and run number. Existing events and turns remain
readable. Update Core producers and consumers together. Older strict decoders reject these fields,
so restore the pre-upgrade backup for rollback. Previously published local links still require
the original files.

### Upgrades from before 2026-11-30 (breaking)

Core no longer contains the upgrades that release `build-36f8bfddc577-46383573740-1` and later releases have
already run. Data that this release or a later one has opened needs no action. For older data:

1. Back up as in [Plan the cutover](#plan-the-cutover), then follow that release's `MIGRATIONS.md`.
2. Start that release once with the existing data and Redis instance. Wait until Core is healthy.
3. If Core logs that workflow consumer-group retirement failed because an older group exists, stop every
   older Core before retrying with `LILAC_CONFIRM_SINGLE_VERSION_WORKFLOW_WAIT_RESOLVER=1`. Current Core
   ignores this variable.
4. Stop the bridge release, then start current Core.

For Compose, work in the existing deployment directory. Keep its project name, environment file and
override files, so `./data` and the project's Redis volume still point to the installation you backed up.
Keep Redis running. Save this temporary override as `bridge.yaml`:

```yaml
services:
  lilac:
    image: ghcr.io/stanley2058/lilac-mono:build-36f8bfddc577-46383573740-1
```

These commands assume the default project name and a single deployment file. Include your usual
`-p`, `--env-file` and extra `-f` options if applicable, with `-f bridge.yaml` last. Before starting Core,
check the resolved image, data mount and Redis connection locally with `docker compose config` using
the same options. Its output can include credentials.

```sh
docker compose -f compose.yaml -f bridge.yaml pull lilac
docker compose -f compose.yaml -f bridge.yaml run --rm --no-deps --service-ports lilac
```

Only for the retry in step 3, insert `-e LILAC_CONFIRM_SINGLE_VERSION_WORKFLOW_WAIT_RESOLVER=1` before
the final `lilac` in the run command. Omit the bridge override when starting current Core.

| Store                                      | Oldest supported version                                                                           | If the data is older                          |
| ------------------------------------------ | -------------------------------------------------------------------------------------------------- | --------------------------------------------- |
| `agent-transcripts.db`                     | Schema 15                                                                                          | Core does not start                           |
| Workflow database                          | Schema 26                                                                                          | Core does not start                           |
| `native-surface.db`                        | Every version                                                                                      | Core upgrades it at startup, as before        |
| Agent-run journal in `request-delivery.db` | Schema 2                                                                                           | Core does not start                           |
| Questions in `request-delivery.db`         | `platform` accepts `native`, and `mode` exists                                                     | Core does not start                           |
| `background-jobs.db`                       | `platform` accepts `github` and `unknown`                                                          | Core does not start                           |
| `discord-search.db`                        | `attachments_hash`, and the attachment cache columns `blob_ref_version` to `blob_cached_at`, exist | Core does not start                           |
| Conversation-memory index                  | `conversation_index_v3` marker with `discord_rebuild_pending`                                      | Core rebuilds it, as before                   |
| Redis `evt.adapter` stream                 | No `workflow-waits` consumer group                                                                 | Core does not trim the stream past that group |

When Core refuses a file, it keeps the data in it. The message names the file and that release. For a workflow
database below schema 26, it names the offline blob migration instead. Do not delete the file to get past the
message.

Core still recognizes `subagent_result` in stored run checkpoints. It skips results the model already saw
and closes an unfinished tool call before delivering a late completion as a generated message.

Core no longer deletes the message cache tables it used in `discord-surface.db` until February 2026.

### Redis syncs each write

Core now relies on Redis to sync each write to the disk before it answers. The Compose files in this repository
and those of the installer run Redis with `--appendfsync always`, but an upgrade does not change the Redis service
of an existing installation. There, a power cut still loses the messages and answers of about the last second, and
nobody hears of it. Change the command of the `redis` service, then run `docker compose up -d redis`:

```yaml
command: ["redis-server", "--appendonly", "yes", "--appendfsync", "always"]
```

Core works without this change, and a rollback can keep it. The volume and its data stay as they are.

### Cards of workflow runs and questions

Workflow database version 30 adds a trigger that marks the card of a run as due whenever the run changes. The
upgrade also marks the cards that an older Core may have left behind the end of their run, and Core redraws them
at its first start.

Questions in `request-delivery.db` get the column `card_due`. Older builds can open the file and ignore the
column. Core does not repair the cards of questions that ended before the upgrade.

### Shorter transcript retention

`agent.transcriptRetention.maxAge` now defaults to `30d` instead of `180d`, and it also applies to native
threads. Core deletes the transcripts of a native thread when its newest one reaches that age. In a DM, which
rarely goes idle, Core deletes the transcript of each turn when it reaches that age. The thread keeps its
messages, and a later run sees the messages of a deleted turn without its tool calls. Core deletes the old
transcripts at its first start, and those of an active DM about a minute later. This cannot be undone. To keep
transcripts longer, set `maxAge` before the upgrade. A version 1 configuration has no such setting, so convert it
to version 2 or 3 first. After a rollback, an older Core refuses the next message in a native thread whose
transcripts are deleted.

At its first start, Core also rewrites `agent-transcripts.db` once with `VACUUM`, so that it can return free
space to the disk in small steps. This needs free disk space of up to twice the size of the file. If it fails,
Core logs a warning, continues, and tries again at the next start. Core also adds indexes to this file, so that
it can delete many transcripts quickly. The schema version does not change, so older builds with the same version
can open the file.

### SQLite write-ahead log

At its first start, Core switches the native, transcript, workflow, Discord, conversation, and discovery
databases to write-ahead logging, as `request-delivery.db` and `background-jobs.db` already use. Schema
versions do not change, and older builds can open the files. Next to each open database there is now a
`-wal` and a `-shm` file. A backup script that copies only the `.db` file of a running Core misses recent
commits, so stop Core first or use SQLite's own backup.

### Interrupted tool calls

A stored run checkpoint can now end in a tool call without a result, so that a restarted Core can tell the
model that the call had started. An older build sends such a call to the provider as it is, and the provider
refuses it. Before a rollback, let active runs finish.

### Delivery keys in tool calls

`orchestrate` no longer takes `commandId`, and `workflow.run.trigger` and `workflow.trigger.create` no longer
take `idempotencyKey`. Calls that still send them fail, so remove `--idempotency-key` and the JSON field from
saved scripts. Core now treats only an identical trigger from the same tool call as a repeat. A script that
relied on a fixed key starts another run or schedule each time, so check `workflow.run.list` or
`workflow.trigger.list` before you run it again.

Core no longer uses the `discord_relay_results` table in the Discord database. It leaves an existing table in
place, and an older build creates a missing one.

### Finished answers

A stored run checkpoint can now have `finishedReply`, the text of a complete reply and the index of its
first message. A restarted Core sends that reply as it is. It asks the model again only for what came after
the reply, such as a queued message or a job that has ended. Checkpoints without the field resume as before.
An older build rejects a checkpoint that has it and restarts the run from its accepted message. Before a
rollback, let active runs finish.

### Published text

A stored run checkpoint can now have `publishedText`, the reply text of the run at that point.
A restarted Core sets the reply back to that text before it continues. Checkpoints without the field
resume as before. An older build rejects a checkpoint that has it and restarts the run from its accepted
message. Before a rollback, let active runs finish.

### Start of the response

A stored run checkpoint can now have `response`: the index of the first message that the run itself has added,
and how often the run has compacted its history. A restarted Core uses it to store the work from before the
restart together with the answer. For a checkpoint without the field it stores as much as before. An older
build rejects a checkpoint that has it and restarts the run from its accepted message. Before a rollback, let
active runs finish.

### Discord delivery IDs

The delivery ID of a Discord message now comes from the message, and was random before. An event that Core
handled but did not acknowledge before an upgrade or a rollback can start a second request for its message.

### Background jobs and their wakes

The request that tells a Discord session about a finished job now has the ID `discord:<channel>:wake:<wake>`, and its
cancel button is `lilac_cancel:v2:<channel>:w:<wake>`. After a rollback, an older Core cannot read this ID, so the
button of such an answer does nothing. The formats of all other requests and buttons are unchanged.

Core adds `wake_accepted` to `background_jobs` in `background-jobs.db` so a restart does not send a job's
wake again after its delivery receipt expires. Existing pending jobs without a recorded acceptance retry
with their stored wake ID. Older builds ignore the column. After a rollback, they can send an unread
event again once its receipt expires.

`delivery` can be `suppressed` while a job still runs because its session was stopped or deleted.
`wake_id` names the last wake that claimed the job. Core ignores old `consecutive_wakes` counts from 0 to 10.
It still reads and writes 11 to hold wakes after Stop until the next user message. A rollback
restores the old limit of ten wakes.

A message that a subagent accepted but ended without reading gets a run of its own, with the receipt key
`subagent-message:<delivery>` in the workflow database. If no such run can start, Core stores a failed one, so that the
sender hears of it. Before a rollback, let active jobs and subagents finish.

### Results of questions in the history

The stored message with the result of a question now has the marker kind `question_result`. After a rollback, an older
Core reads it as a message of a user, and shows the model the same text.

### Messages of a Discord request

`request-delivery.db` has a new table, `request_delivery_input_messages`. It records which Discord messages each
request answers, and which ones a user withdrew before they had a request. Core creates it at startup and deletes
its rows with the request, or after seven days for a withdrawn message. Requests from before the upgrade have no
rows. An older build ignores the table.

### Text that looks like a data URL

Core now accepts a `cmd.request` message in which a text starts with `data:` and has a comma. It refuses
inline data only in the `raw` field. An older Core refuses such a message, so after a rollback a thread with
such a text in its history gets no answer. If a native message of that thread still waits, the older Core
does not start. Before a rollback, let waiting messages and active runs finish.

### Larger native requests

A native RPC request can now have up to 16 MiB instead of 2 MiB, so that the web app can save each text file
that it can edit. An older Core refuses a larger request, also from a newer web client.

### Drafts in the browser

The browser now keeps drafts whose model or command ID has characters such as `/`, `.`, or `:`, for example
`openai/gpt-5.1` or `custom:review`, or up to 512 characters. It also keeps up to 512 drafts of each user,
and no longer 24. After a rollback, the older web bundle shows a draft with such an ID as empty, and replaces
it when the user writes another one there. It also trims the drafts that it can read to the newest 24.

### Unconfirmed messages in the browser

The browser now stores each message until Core confirms it, in the same store as the drafts, so that a reload
does not lose it. The database version does not change. An older web bundle, in an open tab or after a rollback,
does not show these messages, leaves them in the browser, and deletes them at a sign-out. A browser without
IndexedDB or Web Locks keeps these messages in memory only, so a reload loses them there.

### Cached threads in the browser

The browser stores its cached threads in a new format, so each browser loads every thread from Core once more.
Messages and drafts stay. After a rollback, or in an open tab with the older web bundle, a sign-out deletes only
the threads that the older bundle stored. The newer copies stay in the browser until a sign-out with the newer
bundle.

### Workflow agents across an upgrade

A workflow now sends the prompt of an agent under the same delivery ID when Core sends it again, and its cancel
names the attempt that it stops. The database schema does not change. If an older Core sent an agent's prompt just
before the upgrade, the agent can get it once more. A cancel that the older Core sent and that is still on its way
can also stop an agent that was resumed since. Both are possible after a rollback too. To avoid them, let active
workflow agents finish before an upgrade or a rollback.

A resumed workflow now starts each agent that the pause stopped with a new request. Its prompt has a second
message with the marker kind `restart_notice`. After a rollback, an older Core reads that message as one of a user.

### Replies that a workflow waits for

The workflow database now records for each incoming message whether a workflow wait took it or the router got
it, and keeps that record for 7 days in `workflow_adapter_event_suppressions`. This needs no new schema version.
Empty run and operation IDs mean that the router got the message. An older Core reads each record as "a
workflow took it", so after a rollback it ignores such a message if the bus delivers it again. To avoid that,
restore the databases from before the upgrade.

### Which run posted a message

`surface_message_to_request` in `agent-transcripts.db` has a new column, `output_start`. It tells which run of a
request posted a message, so that a reply event that arrives late cannot replace the answer of a later run. Core
adds the column at startup. The schema version stays 15, so older builds that support schema 15 can still open the
file. Links that an older build writes have no value there, so Core treats their messages as those of the first
run, as before.

### When the prompt of a run was put together

`request_transcripts` in `agent-transcripts.db` has a new column, `prompt_composed_ts`: the time in milliseconds at
which the prompt of the run was put together. When a run has summarized the conversation, the time tells which answers
the summary cannot have, so they stay in later prompts. Core adds the column at startup. The schema version stays 15,
and older builds that support schema 15 ignore the column. Rows that an older build writes have no value there, so
Core takes the answers above such a summary as part of it, as before.

### Which messages a summary covers

`request_transcripts` in `agent-transcripts.db` has a new nullable column, `prompt_message_ids_json`: a JSON array with
the IDs of the Discord messages that the prompt of the run covered. Only a run that has summarized the conversation has
a value there, with at most the newest 1,000 IDs. The router sends the IDs in the new optional field `promptMessageIds`
in the `raw` of a request, also for the wake of a job. Core adds the column at startup. The schema version stays 15, and
older builds that support schema 15 ignore the column and the field.

A later prompt leaves out only what is certain to be behind the summary: the messages in this list, those that the row
still has word for word, and those that joined the run. A summary of an older version has no list. Until the conversation
is summarized again, each prompt then repeats the messages before that summary which are still in its part of the chat.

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

### Tool server inputs and outputs

- These inputs now accept only `true` or `false`: `silent` of `surface.messages.send`, `includeRaw` of
  `surface.messages.list` and `surface.messages.read`, `includeAttachments` of `surface.messages.list`,
  `includeSource` of `workflow.definition.get` and `workflow.run.get`, and `includeResultArtifact` of
  `workflow.run.get`. Core used to convert any other value, so that the text `"false"` meant true. Change
  scripts that send `1`, `"yes"`, or `"true"` in JSON, or use flags such as `--silent=1`. Bare flags,
  `--silent=true`, and `--silent=false` work as before.
- `onboarding.git_identity` with `mode=test` no longer returns `repoDir`, because it now deletes the test
  repository after the commit.

### Installed web themes

Core now serves web color themes and styles from `packages/surface-native/builtin-themes/` and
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

### Retired search tools and tools loaded on demand

The Level 1 `glob` and `fuzzy_search` tools are gone. Agents list files with `rg --files` or `fd` in
Bash. `orchestrate`, `read_video`, and `model_catalog` stay available, but agents load them through
`find_tools`, which lists them. With the `claude-code` provider, Claude Code's own `ToolSearch` finds and
loads them instead.

- `tools.fsBackend` is still accepted and has no effect. `grep` always uses ripgrep.
- A custom subagent profile that lists `glob` or `fuzzy_search` still loads and ignores those names. If
  the profile has no Bash, it can no longer list files by name.
- Existing conversations start with the three deferred tools unloaded, even if they called one before.
  A tool loaded with `find_tools` stays loaded in later turns of that conversation.
- An OpenAI `allowedTools` option with `mode: required` that names only deferred tools can't be satisfied
  on the first request. Remove such options before upgrading.
- The SSH remote runner no longer accepts the `glob`, `walk`, and `fuzzy_candidates` operations. Core
  deploys the matching runner.
- `$DATA_DIR/.cache/fff` is no longer used and can be deleted.
- A customized `TOOLS.md` in the data directory is not rewritten. Update any text that names the
  retired tools.
- Stored loaded-tool lists can contain IDs with the new source `builtin`. Older builds ignore them.

### Commands and files through one runner session

Core runs Bash, jobs, and file tools through the `lilac-remote` runner, also on its own host. The Docker
image includes it. A checkout needs `bun run build:remote-runner` before Core can run commands or read files.

- A background job can end with the new stored stop reason `connection_lost`. The jobs database schema is
  unchanged, and old rows stay readable. An older build rejects rows with the new value, so restore the jobs
  database from before the upgrade [to roll back](#roll-back).
- A job on an SSH host stores no process ID.
- The bash tool can return the new error code `connection_lost`.
- Commands on an SSH host get the host's own environment, the non-secret `LILAC_*` values, and the requested
  secret files that the command names.
- SSH hosts other than Linux and macOS on x86_64 or aarch64 can no longer run commands. They had a shell
  fallback before.
- The per-call `rpc` protocol is gone. Core uploads the new runner on first use. When it first connects to
  a host, it deletes the runner versions in `${XDG_CACHE_HOME:-~/.cache}/lilac/remote-runner` that no session
  started from for 30 days.

### Secret requests in web

Agents on the native surface can load `request_secret`, which asks for passwords, keys, tokens, or a
whole login. The values stay out of the conversation, but anyone who can read the thread sees what was
asked for. Core writes each value to its own file in `$DATA_DIR/requested-secrets/`. A file expires after
2 hours unused, or 24 hours after creation, and Core deletes it on its next cleanup. Files stay on disk
while Core is stopped. Anything that copies the data directory can include these files.

- The native protocol gains the `secrets.answer` call and the `data-secret-request` message part. Deploy
  Core, web, and TUI together, and reload web tabs that were open during the upgrade.
- The database schema version is unchanged, but older builds reject turns that hold the new part. Restore
  a pre-upgrade native database to roll back.

### Discord threads inherit the channel allowlist

A channel in `surface.discord.allowedChannelIds` now also admits its threads and forum posts for
messages, slash commands, and tools, as conversation memory already did. Those used to need the thread
itself or its server allowlisted. After the upgrade Lilac can respond and read in every such thread it
can see, private ones included; the router settings still decide when it responds. There is no setting to
exclude a single thread; limit what the bot can see with Discord permissions. Servers in
`allowedGuildIds` behave as before.

Buttons, question forms, and `/model` autocomplete now check the allowlist too. Old buttons in a channel
you have since removed from it answer "Not allowed in this channel."

### Native output segments

Stored native turns can record an optional `segments` list on their private output provenance. Existing
turns decode unchanged. Older strict decoders reject the field, so restore a pre-upgrade native database
to roll back.

### Resent native messages

The fingerprint that tells a resent message from a changed one no longer has the mode, model, reasoning level and
device. Core still accepts the fingerprints of rows from before the upgrade. After a rollback, an older Core reports a
conflict when a page sends a message again that the newer Core had stored. The message itself is not lost.

### Run numbers in native output

Native output events have an optional `run`, and stored native inputs and agent streams the optional
`outputRun` and `projectedRun`. With them, Core keeps output of an ended run that arrives late out of the
answer. Events and records without them read as before. Older strict decoders reject the fields, so restore a
pre-upgrade native database to roll back.

### Run numbers in Discord and GitHub answers

Core counts the runs of each Discord and GitHub request in the new table `answer_runs` of `request-delivery.db`.
The reply event carries the optional `run` and `firstRun`, and the output events the optional `run`, so the relay
tells the text of an ended run from that of its successor. A final text with the optional `adds` ends what the
run has said. A final text of a numbered run without it is the whole answer. Events without a number read as
before.

Older builds ignore the table but reject the new event fields. To roll back, first let the running requests end.
An older build moves the events that it had not read to the dead letters.

### Stored messages and end of an answer

`answer_runs` also stores whether the surface shows the end of an answer (`settled_run`) and whether a user has
cancelled it. The new tables `answer_moves` and `answer_messages` store where a steer moved the answer and which
messages it has. After a start, the relay finishes the answers that have no such end. The rows stay
as long as the row of the answer, because a crash can repeat a run whose answer has settled.

Requests from before the upgrade have no rows, so the relay does not go on with their answers. Older builds ignore
the tables.

### Schedules

Agents on native and Discord can load `schedule`, which runs them again in the same conversation. Core creates
`$DATA_DIR/schedules.db`. Schedules without their own time zone use the `TZ` of the Core process; see
[time zone](docs/docker-deployment.md#time-zone).

- The native protocol gains the `data-schedule` message part, the `schedules` calls, and the `hasActiveSchedule`
  thread field. Deploy Core, web, and TUI together, and reload web tabs that were open during the upgrade.
- Native turns can hold the new part, and stored inputs the new `scheduledRun` field. The database schema
  version is unchanged, but older builds reject both. Restore a pre-upgrade native database to roll back.
- Builds from before schedule support ignore `schedules.db`, so schedules stop.
- A recurring check whose warning could not be delivered keeps `unreportedFailure` in
  `schedules.last_check_json` until a run is accepted. Existing rows need no conversion. Earlier
  builds with schedule support reject rows with that field. Restore the pre-upgrade database to roll back.
- A customized `AGENTS.md` in the data directory can still tell the agent to keep watches in `heartbeat/WORK.md`.

### Heartbeat

The heartbeat keeps one transcript across its wakes, and its follow-ups are schedules. Settings do not change, and
an install whose heartbeat is off stays off. If the notes have matters with a check time, the first wake after the
upgrade copies `heartbeat/WORK.md` and `heartbeat/topics/` to `heartbeat/archive/`, then moves those matters to
schedules. `HEARTBEAT.md` is not changed.

- `schedules.db` gains the platform `heartbeat` and the row `heartbeat-discovery`. The native protocol gains the
  same platform, and a schedule's `thread` becomes optional. Deploy Core and web together, and reload open web tabs.
- The transcript of the session `__heartbeat__` holds its whole history. A save deletes the session's earlier rows,
  which held only the last answer of each wake.
- To roll back, stop Core, run
  `sqlite3 "$DATA_DIR/schedules.db" "PRAGMA foreign_keys = ON; DELETE FROM schedules WHERE platform = 'heartbeat'"`,
  and restore the oldest copy of the notes that the move made. A build that has schedules but not this change cannot
  read these rows. Follow-ups created after the upgrade are lost, so write down their notes first.

### Local sign-in sessions

Local sign-ins are kept in `native_web_sessions`, as Clerk sign-ins are. They last 90 days from their last use and
survive a restart. Everyone who uses local sign-in signs in once more after the upgrade.

- The database schema version is unchanged. Rows of local sessions have a `provider_session_id` that starts with
  `local:`. Older builds ignore them, so a rollback needs one more sign-in.
- The `token` that `POST /api/auth/login` returns is no longer a JWT. It still works as a bearer credential.
- A changed `LILAC_NATIVE_LOCAL_USERNAME`, `LILAC_NATIVE_LOCAL_PASSWORD_HASH` or `LILAC_NATIVE_SESSION_SECRET` ends
  the earlier sessions at the next start.
- The first start removes push subscriptions from before the upgrade. A device restores its own after it signs in.

### Workflow triggers

- `workflow.trigger.create` rejects a timestamp in the past. It used to accept one and run at once.
- Only the user who created a trigger can cancel it from the same client. On native, a request acts as the
  starter of its thread, so everyone who can edit the thread counts as that user. Triggers without a known user, and
  callers without one, work as before.

## Core unified blob storage clean break

Runtime startup does not read or rewrite blob state from before transcript schema 6 or workflow schema 26. Core stops, and so does release `build-36f8bfddc577-46383573740-1`, which prints the migration command.
Run the migration before you start that release. Commit `f2c90667` is the last one that contains the
migration tools. Check it out, stop Core, back up its data, and run:

```sh
bun run migrate:blob-storage -- --config /path/to/core-config.yaml --data-dir /path/to/data
```

Use `--dry-run` for a read-only preflight, and set the same `SQLITE_URL` that Core uses. The migration
is transactional per database, not across the object store and every database. If it fails after
mutation starts, keep Core stopped, restore the backup, and rerun. It discards queued Redis work and
rebuildable caches, so drain accepted work first.

Moving a whole store between local and S3 is also offline: preserve object IDs, verify every durable
reference at the destination, then switch the configuration.
