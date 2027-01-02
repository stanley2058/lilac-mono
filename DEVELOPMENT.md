# Development

This guide covers running and changing Lilac from a source checkout. For installation with published
images, use the [installation guide](docs/installation.md).

Read [PROJECT.md](PROJECT.md) for architecture and workspace ownership, and [AGENTS.md](AGENTS.md) for
repository rules. The workspace packages live in `apps/*` and `packages/*`. Run the commands below from
the repository root unless stated otherwise.

## Set up the workspace

Use the Bun version pinned in [package.json](package.json), then install dependencies once:

```sh
bun install --frozen-lockfile
```

The `ref/` submodules contain upstream reference code. Fresh clones skip them by default. Fetch
them when you need to inspect the upstream sources:

```sh
git submodule update --init --checkout --recursive -- ref/
```

The full checks also use Node.js, Python 3, `rg`, `fd`, FFmpeg with `ffprobe`, and ImageMagick 7
with HEIC decoding. Node.js must support `--experimental-strip-types`. Building the Linux tool CLI
requires Go. Redis-backed integration tests need a running Redis server and `REDIS_URL`.
[CI](.github/workflows/ci.yml) uses Redis 7.

## Run Core from source

For HEIC and HEIF previews, put ImageMagick 7's `magick` with HEIC decoding on Core's `PATH`.
For `read_video`, install FFmpeg and make sure `ffmpeg` and `ffprobe` are on Core's `PATH`.

Core needs a reachable Redis server, model-provider authentication, and Discord configuration.
Use [.env.example](.env.example) as the reference for environment-variable names. Set `REDIS_URL`,
`DISCORD_TOKEN`, and the credentials for the providers selected in your config, either in the process
environment or a root `.env` file. Leave unused optional variables unset.

Core stores configuration and state in `DATA_DIR`, which defaults to the repository's `data`
directory. Prepare the config without replacing an existing file:

```sh
mkdir -p data
cp -n packages/utils/config-templates/core-config.example.yaml data/core-config.yaml
```

If you set `DATA_DIR`, put `core-config.yaml` in that directory instead. Edit the model selections and
Discord channel/server allowlists before starting Core. The
[configuration guide](docs/core-config.md) explains editor hover documentation and completion;
[config migrations](docs/core-config-migrations.md) documents version changes.

Build the library that parses workflow scripts and the runner for commands and files. Core does not
start without the first, and cannot run commands or read files without the second. This needs `cargo`.
Build them again after you pull a change to `packages/workflow/native` or `apps/remote-runner`:

```sh
bun run build:native
```

Start the runtime:

```sh
bun apps/core/src/runtime/main.ts
```

The repository's Compose Redis service has no published host port. When running Core on the host,
`REDIS_URL` must point to a Redis endpoint reachable from the host. Run a Redis of your own with
`--appendonly yes --appendfsync always`, or a power cut loses messages and answers of about the last second.

## Build and run the containers

Build the Core image and smoke-test it without Redis, Discord, or provider credentials:

```sh
bun run docker:build --tag lilac:dev .
bun run docker:verify-image
```

The repository's [compose.yaml](compose.yaml) builds Core from source and includes Redis. Configure
the `data/core-config.yaml` bind mount and pass the required environment variables into the service.
Compose only forwards variables declared in its service configuration; a provider key in your host
environment or root `.env` file alone does not put it in the container.

Compose reads overrides from your shell and the root `.env`. Leave `REDIS_URL` empty to use the
bundled Redis service. Use paths inside the container for `DATA_DIR` and `LILAC_WORKSPACE_DIR`.
Changing `DATA_DIR` leaves the bind mount at `/data` and the other path defaults unchanged.
If you also run Core on the host, keep host-only settings in a separate env file and unset them in the
shell you use for Compose.

```sh
bun run docker:compose:build
docker compose up -d
bun run docker:verify
docker compose ps
docker compose logs -f lilac
```

The build wrappers attach source build metadata. `bun run docker:verify` runs the operator tool CLI
inside the running Core container. See [Docker deployment](docs/docker-deployment.md) for storage,
UID settings, operator access, and diagnostics. The optional desktop gateway and runner are described
in [computer-use deployment](docs/computer-use.md).

## Build the tool CLI

The `tools` executable calls Core's tool server. With Core or the standalone tool server running:

```sh
bun --cwd apps/tool-bridge run build
./apps/tool-bridge/dist/tools --list
```

On Linux, `dist/tools` is a Go launcher backed by a resident Bun worker. Other platforms build a
standalone Bun executable that runs the client directly. The resident Unix-socket path is Linux-only.
When copying the build elsewhere, keep `tools`, `tools-worker`, `tools-build-id`, and
`tools-build-info.json` in the same directory.

The client defaults to `http://localhost:8080`. Core listens only on
`127.0.0.1`. Set `TOOL_SERVER_BACKEND_URL` when connecting elsewhere, for example through an SSH tunnel.
For operator calls in the Core container, use the commands in
[Docker deployment](docs/docker-deployment.md#operator-token).

For tool-server development without the event bus or surfaces, run this entry point instead of Core:

```sh
bun apps/tool-bridge/index.ts
```

It uses the same `DATA_DIR` and starts the tool server on `LL_TOOL_SERVER_PORT`, defaulting to `8080`.

## Work on the installer

The interactive setup CLI lives in `apps/installer`. Run its focused checks and build a standalone
binary with the root scripts:

```sh
bun run test:installer
bun run typecheck:installer
bun run build:installer
```

The output is `apps/installer/dist/lilac-<platform>-<architecture>`. For example, on Linux x64:

```sh
./apps/installer/dist/lilac-linux-x64 --help
./apps/installer/dist/lilac-linux-x64 --version
```

`build:installer --target` accepts `linux-x64`, `linux-arm64`, `darwin-x64`, or `darwin-arm64`.
`--outdir` selects the output directory. Compiled binaries include Bun and disable automatic loading
of the invoking directory's `.env`, `bunfig.toml`, `tsconfig.json`, and `package.json` files.

See [installation and release operations](docs/installation.md) for the setup flow, image and release
overrides, and scheduled publication. Run interactive setup from the directory you intend to use for
the installation; that directory is its default storage location.

## Run checks

Use the root scripts for repository checks:

```sh
bun run check              # every repository gate, concurrently, reusing unchanged passes
bun run ci                 # the same gates without reuse; CI splits them with --group and --shard
bun run test:core          # Core, Tool Bridge, and shared dependencies
bun run test:all           # all tests, including the architecture and syntax rules
bun run lint
bun run typecheck
bun run fmt:check
```

Use focused workspace tests and typechecks while iterating. Run `bun run check` against the final
changes before every commit.

`check` starts each gate as soon as the CPUs it needs are free, and skips a gate whose inputs match a
run that already passed. A workspace's typecheck and tests read that workspace, the workspaces it declares or
reaches by relative import or quoted file path, and every file outside `apps/` and `packages/`
except Markdown and `.github/`.
Other gates read the whole repository. Passes are recorded under `node_modules/.cache/lilac-gates/`.
`bun scripts/run-gates.ts check --no-reuse` runs everything again. Architecture-controlled changes also need the checks and registrations
described in [the architecture gate guide](scripts/architecture/README.md).

Core test workers keep their globals and loaded modules from one test file to the next (`--no-isolate`),
as do the tests of `apps/web`, `apps/installer`, `packages/utils`, `packages/fs` and
`packages/event-bus`. A test must restore the globals, environment variables and
handles it changes. CI runs `test:isolated`, which loads modules afresh for every Core test file, so a
test that depends on an earlier file passes locally and fails there.

`lint:oxlint` runs only oxlint's own rules. The `lilac/*` rules run in `lint:architecture`, so use
`bun run lint` to get both.

The architecture lint is a Rust crate in `scripts/architecture/native`. It also resolves the provider
option types for `codegen:model-options`. `bun run lint` and `bun run check` therefore need `cargo` on
`PATH`. The first run in a checkout builds the crate, which takes about a minute.

### Bus contract tests

Bus integration tests use Redis through the production typed bus. Core tests also use the durable
request coordinator and a temporary SQLite delivery store. Redis must be reachable through `REDIS_URL`
or the default `redis://127.0.0.1:6379/13`; these tests fail when Redis is unavailable. Cleanup scans
the whole database, so a `REDIS_URL` that names a database full of other keys makes them slow. They run in the
normal workspace test scripts and CI.

Each request producer needs coverage that invokes the real producer and observes its event through
the production bus. A successful `publish` stub does not establish contract compatibility. Stub
external GitHub, Discord, and model calls at their boundaries. Use
`packages/request-delivery/tests/helpers/real-core-bus.ts` for isolated Core bus tests, await
observable delivery or commit with a deadline, and close the fixture in cleanup. Restart tests retain
and reopen their SQLite store. Tests must not synchronize with fixed sleeps.

Coverage lives with the subsystem:

| Contract                                                                                            | Tests                                                                            |
| --------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------- |
| Every catalog event: publish, consume, fetch, reject invalid payloads, quarantine malformed entries | `packages/event-bus/tests/event-contract-redis.test.ts`                          |
| Redis delivery leases, retries, acknowledgements, recovery, stream retention                        | `packages/event-bus/tests/redis-streams-bus.test.ts`, `event-delivery.test.ts`   |
| Durable request publication, ambiguous outcomes, restart, acceptance and commit races               | `packages/request-delivery/tests/request-delivery-real-bus.test.ts`              |
| GitHub webhook ingress, review replacement, duplicate delivery and failed publication retries       | `packages/surface-github/tests/github-webhook-real-bus.test.ts`                  |
| Adapter events, Discord routing, control requests and output relay                                  | `apps/core/tests/surface/bridge/surface-real-bus.test.ts`                        |
| Agent prompt queues, steering, follow-up, cancellation, output and failure lifecycle                | `apps/core/tests/surface/bridge/bus-agent-runner-redis.test.ts`                  |
| Native RPC requests, controls, attachment admission, output and reconnect                           | `apps/core/tests/surface/native/integration.test.ts`, `output-failure.test.ts`   |
| Workflow dispatch, restart, cancellation, waits, actions, scheduling and parent/child convergence   | `packages/workflow/tests/`, `apps/core/tests/workflow/`                          |
| Heartbeat lifecycle, orchestration controls and attachment output                                   | `apps/core/tests/heartbeat/heartbeat-real-bus.test.ts`, `apps/core/tests/tools/` |

The catalog test checks fixture completeness against the production event catalog. Add a fixture when
adding an event, and add producer/consumer integration coverage when introducing a new bus path.

### Recovery and resilience tests

The ordinary workspace tests also exercise process death, competing consumers, bounded load, and
retained-state upgrades:

- `apps/core/tests/surface/bridge/request-process-crash-*.test.ts` kill a Bun worker at durable
  request boundaries, one boundary per file, and recover through a separate worker with the same
  Redis and disk state.
- `packages/event-bus/tests/competing-consumers.test.ts` verifies that a replacement consumer fences
  a stale handler after lease takeover.
- `apps/core/tests/surface/bridge/bus-agent-runner-load.test.ts` and
  `packages/event-bus/tests/redis-load.test.ts` exercise queued work, session independence, slow
  consumers, retention, and connection bounds with finite workloads.
- `apps/core/tests/surface/bridge/retained-state-upgrade.test.ts` and the workflow store tests
  exercise supported retained-state upgrades through current recovery code. Documented clean breaks
  remain rejection or non-replay cases.

Run the Docker-dependent cases separately:

```sh
bun run test:resilience
```

This command requires a running Docker daemon and the `redis:7-alpine` image. It creates disposable
Redis containers with AOF persistence and loopback-only ports. On native Linux Docker, the containers
share the host network and Redis binds to a free port on `127.0.0.1`. This avoids creating and removing
virtual network interfaces that can interrupt Chromium. Docker Desktop, rootless Docker and other
platforms keep loopback port publishing. The same helper serves end-to-end and stress tests.
It never stops the Redis instance at
`REDIS_URL`. The tests cut real TCP connections, restart Redis with retained data, and boot Core in
child processes with temporary configuration and a local model endpoint. The `.case.ts` suffix keeps
these cases out of default workspace discovery; the explicit command runs them without skipping when
Docker is missing. CI runs this command after its ordinary checks.

The load cases use finite workloads and assert ordering and resource bounds. Recovery retains the
at-least-once semantics for model calls and external effects documented in `MIGRATIONS.md`.

### End-to-end agent scenarios

`apps/core/tests/e2e` boots the real Core runtime in a child process and drives it the way a person
and a model would. Each file starts its own Core with a disposable Redis container, a temporary data
directory, and a scripted model server. Core talks to that server over the real provider wire
protocols: chat completions, OpenAI Responses over SSE, and Responses over WebSocket. Clients are the
production `NativeClient`, wired like the web app (cookie-only socket) or the TUI (bearer header).
Agents reach Level 2 tools through a `tools` command that runs the current tool-bridge client.

```sh
bun run test:e2e
```

A scenario script decides each model step from the conversation Core sent, so a test can assert what
the agent saw (offered tools, tool results, history) and what clients rendered. Route a thread to a
script by putting the tag that `model.script(name, …)` returns in the user's message; the newest tag
in a conversation wins. Use these scenarios for behavior that crosses process or package boundaries.
Keep single-module behavior in ordinary tests.

To debug a failure, keep Core's output with `LILAC_E2E_LOG_DIR=<dir>` and raise its log level with
`LILAC_E2E_LOG_LEVEL=debug`. Failure messages include every model request and reply. A known bug can
land as `test.failing` with a comment that names it; its fix flips the test back. Like the resilience
cases, these need Docker and the `redis:7-alpine` image. CI runs them after the resilience cases.

`upgrade.e2e.ts` starts the release pinned in `apps/core/tests/e2e/harness/previous-release.ts`, then upgrades
its data to HEAD. Move `PREVIOUS_RELEASE_COMMIT` when you refresh the
[client schema snapshot](#client-wire-compatibility), and always after a release that changes a stored data
contract. To test another release once, set `LILAC_E2E_PREVIOUS_TAG` to its tag or full commit ID.

### Stress harness

`apps/core/tests/stress` sends large and awkward data through the production entry point, then audits every
case the same way: lost or altered text, stuck work, event-loop stalls, memory, stored bytes, growth, damage
to an unrelated thread, and whether Core stops cleanly.

```sh
bun run test:stress
bun run test:stress:full
bun test --timeout=600000 ./apps/core/tests/stress/state.stress.ts
```

`timings.json` lets `test:stress` start the slowest lanes first. After a lane changes a lot, measure again with
`bun run test:stress --update-timings`. With 6 lanes at once instead of 4, cases missed their time limits.

Each lane is one file, and the last command runs one of them:

| Lane      | What it covers                                                                              |
| --------- | ------------------------------------------------------------------------------------------- |
| `reply`   | One model answer: size, shape, and reasoning                                                |
| `state`   | Old data in bulk, then restarts                                                             |
| `crash`   | A crash or a stop at each point of a turn                                                   |
| `faults`  | A slow or lost Redis, a Discord outage, a full disk, a large provider error                 |
| `tools`   | Output, files, searches, jobs, and edits                                                    |
| `history` | Long threads, compaction, images, and steering                                              |
| `fanout`  | Wide workflows, many threads at once, and agents after many old requests                    |
| `memory`  | Search, summaries, and discovery over old threads and Discord messages                      |
| `storage` | Attachments, large and cut-off uploads, and slow S3                                         |
| `browser` | The web app in a headless browser: long answers, lost connections, and a full browser store |

All of them take about 9 minutes with four lanes at a time, or 25 at the full sizes with two. None runs in CI. They
keep the disk busy, which slows other work on the machine. They need Linux with a systemd user session, `bwrap`,
`unshare`, and Docker. `storage` also needs `openssl`, and `browser` needs Chrome or Chromium, from `PATH` or
`CHROMIUM_PATH`. Core runs under a 4 GiB memory limit with its own Redis, data directory, home, and `/tmp`. With `perf`
installed, growth is also measured in instructions.

`random-crash` prints its seed. Set `LILAC_STRESS_SEED` to run the same moments again. `LILAC_STRESS_ROOT` runs
the Core of another checkout, which shows whether a case still finds a bug that is fixed here. That checkout
must not be under `/tmp`.

A case fails when its verdicts differ from its entry in `harness/known.ts`. Remove the entry when you fix
the bug it names. The remaining lanes are planned in `plan/stress-harness.md`.

### Deterministic simulation

`apps/core/tests/simulation` runs production code under a virtual clock and a model of Redis, chooses the order of events
and the faults from a seed, and checks what users can observe. One case takes less than a second to a few seconds and
repeats exactly. Use the stress harness for real processes, disks, memory and Redis.

```sh
bun run fuzz --duration 10m --workers 8              # a campaign on the committed code
bun run fuzz --scenario core --dirty                 # one scenario, with the changes of this checkout
bun run fuzz --resume <campaign>
bun run fuzz:report [<campaign>]
bun run fuzz:replay <case.json> [--trace] [--logs]
bun run fuzz:minimize <case.json>
bun run fuzz:plants [<name>...] [--workers 8]        # does a check catch each planted bug?
```

| Scenario      | What it runs                                                                                                                                                                            |
| ------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `publication` | Request publication and its recovery                                                                                                                                                    |
| `delivery`    | Redis delivery with one consumer, two, or an ordered one                                                                                                                                |
| `workflow`    | The workflow engine, waits, triggers and sandbox program, with a model of the agent runner                                                                                              |
| `core`        | The Discord router, request delivery, agent runner, journal, output relay and workflows, with a model of the chat and the language model                                                |
| `tools`       | `core` with agents that use many tools, on a host that often fails them                                                                                                                 |
| `workers`     | `core` with real subagents, or with workflows that users and triggers start and stop                                                                                                    |
| `chat`        | The real Discord adapter and discord.js over a model of Discord's REST API and gateway in `models/discord/`                                                                             |
| `client`      | The native surface with two tabs of one browser, an independent client and a cold one, with the real page cache, drafts and stored sends. The agent and the React components are models |
| `native`      | The browser of `client` with the request delivery, journal, Redis bus and agent runner of `core`, with a model of the language model                                                    |
| `surfaces`    | One Core with both: people write on Discord and in the browser, and agents reach the conversations of the other surface                                                                 |

Half of the cases of a campaign are new. The other half changes earlier cases that reached something rare: a state that
production logs or ends in, or a fault that met a certain operation. A new case is one seed. A changed case drops some
decisions, adds others, and can take parameters or decisions of another case. A scenario can name more states with
`features()`. A campaign avoids the conditions of a frequent known failure in most cases.

A few small cases run in the ordinary tests. `bun run test:simulator` plays cases of every scenario three times to show
that they repeat exactly, and runs a small campaign. CI runs it, and `bun run check` does not, so run it after you change
the simulator. Longer campaigns run in neither. A campaign keeps its state in
`~/.local/state/lilac-fuzz`, with a copy of the revision that it tests, so later work in the checkout does not change it.
Its result does not depend on the number of workers. To move a campaign, copy its directory and the copy of its revision,
then resume it.

`core`, `client` and `native` get four cases for each one of the other scenarios, and `workers` gets two, because they
found nearly every product bug so far. `surfaces` also gets two, because it joins two of them.

The parameters of a `core` case choose what else happens. Most cases have at most a few of them, so that each stays easy
to read:

| Parameter                  | What it adds                                                                                                                                           |
| -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `extra`                    | Background `jobs`, `questions`, workflow `cards` with buttons, real `tools`, or `schedules`                                                            |
| `host: remote`             | With `tools`, some work is on an SSH host that can refuse, drop, freeze, reboot or get another address                                                 |
| `talk: lively`             | People edit, delete, react, divide, attach files, open threads and cancel from the menu                                                                |
| `gate: on`                 | The router gate decides in active channels                                                                                                             |
| `stops: anytime`           | Somebody stops Core at any moment                                                                                                                      |
| `users: anytime`           | People write while Core is down, starts or stops                                                                                                       |
| `watchdog`, `heartbeat`    | The health watchdog and the heartbeat run                                                                                                              |
| `settings: edited`         | Somebody edits the configuration                                                                                                                       |
| `safety`                   | With real `tools`: channels are `restricted`, one is beside a trusted one (`mixed`), or somebody `changes` the setting                                 |
| `clock`                    | The clock `jumps`, or `days` pass between messages                                                                                                     |
| `conduct`                  | The model is slow or hangs, its provider fails, it has a spare model, calls several tools at once, varies how it speaks, or has a small context window |
| `redis: outages`, `server` | Redis is away for longer than its client waits, `restarts`, `loses` its last writes as one without `appendfsync always` does, or is `full`             |

In `native`, `extra` adds background `jobs`, `questions`, `posts` from other conversations, real `tools`, real
`subagents`, `runs` of workflows that users and triggers start, or `secrets` that the agent asks a user for. In some of
these cases a user stops the run, takes the message back, or archives or deletes the conversation while what the agent
has begun still works.

`schedules` lets its agents make real schedules, which users also see and change on a page. With `lookups: fail`, Core can
fail to look up their conversation for long, which also delays the last run. With real `tools`, `safety` gives
conversations to a guest who may use only restricted tools: both (`restricted`), one beside one of the owner (`mixed`), or
the owner changes what the guest may use (`changes`).

In `surfaces`, `links` says who of the web has an account of Discord: the `owner`, `both` people, `nobody`, or it
`changes` meanwhile. With `provider: outages`, the service that knows the accounts is slow or down. An agent of the web
sends to a channel, steers or stops its run, and reads it. An agent on Discord reads the conversation that has written to
it. Both plan runs, which the `heartbeat` lists.

In `tools`, `kit` chooses what the agents work with. The plans of a kit are in `models/tools/plan-<kit>.ts`, those of
`files` in `plan.ts`, and those of `questions` in `models/questions.ts`. `scenarios/core/tool-kit-checks.ts` names the
checks of each kit, and `question-checks.ts` has those of `questions`:

| Kit         | What the agents do                                                                                |
| ----------- | ------------------------------------------------------------------------------------------------- |
| `files`     | Read, search, edit and patch files, run commands and jobs                                         |
| `surface`   | Send, edit, delete and page Discord messages, and react to them                                   |
| `lookup`    | Page and search earlier conversations, find tools, models and skills                              |
| `config`    | Change `core-config.yaml` at the same time                                                        |
| `web`       | Fetch pages, search and generate videos, from servers that are slow, fail or send half of a body  |
| `media`     | Read pictures, documents and videos, and keep attachments and long outputs as files. Needs FFmpeg |
| `questions` | Ask people with the real `question` tool                                                          |

`tool-coverage.test.ts` fails when production has a tool for the model that no case uses.

In `client`, `files`, `auth` and `people` add uploads, sessions with sign-out, and a second user. `storage`, `sockets` and
`absence` make the browser storage fail, clients read slowly, and days pass.

A life of Core can also end inside an event, around each commit and file change. SQLite, files, blob storage, clocks and
turns fail or take time. A scenario turns these on in its `rates`: `cut`, `sqlite`, `file`, `blob`, `clock`, `suspend`,
`skew`, `cpu` and `rows`.

The simulator starts and stops Core with `request-pipeline-start.ts` and `request-pipeline-stop.ts`, as `main.ts` does.
It leaves out GitHub, plugins, MCP, the search and summary workers, title generation, and the rendering of the web client.

To run a campaign, or to triage and fix its findings, follow the `lilac-simulator` skill in
[.agents/skills/lilac-simulator](.agents/skills/lilac-simulator/SKILL.md). Real faults that are accepted are in
[KNOWN-LIMITS.md](apps/core/tests/simulation/KNOWN-LIMITS.md), and those that wait for a fix are in
[OPEN-FAULTS.md](apps/core/tests/simulation/OPEN-FAULTS.md).

`fuzz:replay` exits with 0 for a pass, 1 for a failure, 2 for a case whose recorded faults never came up, and 3 for a case
that ran out of its limits or broke the simulator. With `--strict`, 4 is a run that differs from the recorded one. A 2 is
not a pass. A recording of another `SIMULATOR_VERSION` is refused, also with 1, but without a `FAILS` line. `--root <path>`
replays a case in another checkout.

A finding is one failed check, so it can hold several bugs. The causes that `fuzz:report` lists for it differ in the last
fault and in the logs after it, and `findings/<ID>` has the saved variants. One bug can show up as several causes, and two
bugs can share one. `fuzz:report <campaign> --finding F-0001 --mark product|harness|infrastructure|known --note "..."`
records a verdict for the whole finding. `--confirmed` says that a real Core or a real Redis has shown it.

`plants/<name>.patch` holds a bug that a check must catch: a small patch for the production code after the lines
`scenario: <name>`, `cases: <count>` and a sentence about the check. `fuzz:plants` applies each one to a copy of the commit
(`--dirty`: of this checkout) and runs up to that many cases, until one fails that passes without the plant. It ends with
exit code 1 if a plant is missed or no longer applies, or if one of these cases fails without its plant too. It does not
show that the commit itself is clean: run a campaign for that. `expected: missed` marks a bug that no check catches yet.
Remove that line when the command says so. Add a plant with every new check. A plant that matters only to some cases
names their parameters in a line such as `parameters: host=remote`, and then every case has them.

While you build one part of the simulator, run only its own plants, tests and short campaigns. Run everything once, after
all parts are joined.

A new Redis command needs a model that matches Redis. `redis-parity.test.ts` compares the two. `REDIS_PARITY_SEEDS=300`
compares more seeds. Raise `SIMULATOR_VERSION`
when old decisions get another meaning.

### S3 blob storage against rustfs

The S3 blob adapter tests in `packages/blob-storage/tests/s3-real-server.test.ts` run against a real
S3-compatible server. They cover conditional creates under concurrent writers, server-side copy,
private ACLs, ListObjectsV2 paging, multipart uploads, and aborted uploads. Without the
`LILAC_BLOB_S3_TEST_*` variables they are skipped. CI runs them against the rustfs image pinned in
[CI](.github/workflows/ci.yml), which matches production.

Start rustfs, create a bucket with a SigV4-signed `PUT`, and run the tests:

```sh
docker run -d --rm --name lilac-rustfs-test -p 127.0.0.1:9000:9000 \
  -e RUSTFS_ACCESS_KEY=lilac-test-access -e RUSTFS_SECRET_KEY=lilac-test-secret-key \
  rustfs/rustfs:1.0.4
curl -fsS http://127.0.0.1:9000/health
export LILAC_BLOB_S3_TEST_ENDPOINT=http://127.0.0.1:9000
export LILAC_BLOB_S3_TEST_BUCKET=lilac-blob-test
export LILAC_BLOB_S3_TEST_ACCESS_KEY_ID=lilac-test-access
export LILAC_BLOB_S3_TEST_SECRET_ACCESS_KEY=lilac-test-secret-key
curl --fail-with-body -sS --aws-sigv4 "aws:amz:us-east-1:s3" \
  --user "$LILAC_BLOB_S3_TEST_ACCESS_KEY_ID:$LILAC_BLOB_S3_TEST_SECRET_ACCESS_KEY" \
  -X PUT "$LILAC_BLOB_S3_TEST_ENDPOINT/$LILAC_BLOB_S3_TEST_BUCKET"
bun run test:s3
docker stop lilac-rustfs-test
```

`bun run test:s3` fails when the variables are unset instead of skipping. The bucket `PUT` is
idempotent. Each test writes under its own random prefix, so reruns need no cleanup.

### Runner

`apps/remote-runner` is a Rust crate that builds `lilac-remote`. Core starts it to run local commands and file
operations, and uploads it to SSH hosts. Build it before you run Core from a checkout, and again after a
change to the crate.
Its toolchain, `rustfmt` and targets are pinned in `apps/remote-runner/rust-toolchain.toml`. `cargo`
must be on `PATH`; Homebrew's `rustup` installs it in `/opt/homebrew/opt/rustup/bin`, which Homebrew
does not link.

- `bun run build:remote-runner` builds the target for this machine into
  `apps/remote-runner/dist/<target>/lilac-remote`. The test scripts of the packages that use the runner build it
  first. The SSH tests drive the real binary through a shim that stands in for `ssh`.
- `bun run build:remote-runner -- --all` builds every target, as the Docker image does. Linux targets
  link with `rust-lld`. macOS targets need `zig` on `PATH` when built off a Mac.
- `bun --cwd=apps/remote-runner run test` runs `cargo fmt --check` and the tests of the crate and the client.

The runner protocol is private to one Core build and the binaries built with it, so it needs no
compatibility window. Raise `PROTOCOL_VERSION` in `src/frame.rs` and `client/frames.ts` when you change it, so
that a stale local build is reported. `packages/execution/tests/ssh/remote-filesystem-parity.test.ts` expects
the same results from a local and a remote runner.

### Workflow parser

`packages/workflow/native/workflow-parser` is a Rust crate that builds the shared library Core loads through
`bun:ffi` to check workflow scripts and find their host calls. `bun run build:workflow-parser` builds it
into the crate's `dist` directory. The workflow and Core test scripts, `test:e2e` and the Docker image build it too. The library and
`packages/workflow/src/workflow-parser.ts` ship together, so their JSON answers need no version.

The crate and the architecture lint both use the `tsrs` crates. When you upgrade `tsrs` in the root
`package.json`, change the versions in both `Cargo.toml` files.

Read [MIGRATIONS.md](MIGRATIONS.md) before changing stored data or versioned contracts. Active
implementation plans are indexed in [plan/README.md](plan/README.md).
For extension development, see [plugin authoring](PLUGIN_AUTHORING.md) and
[skill authoring](docs/skill-authoring.md).

## Client wire compatibility

`bun run test:e2e` includes `wire-compat.e2e.ts`. It starts real Core with the scripted
model and the production NativeClient over HTTP/SSE, and checks bootstrap JSON, oRPC
results and subscription events before client processing, plus cache patches and
committed projection rows, against frozen JSON Schemas in
`packages/client-protocol/compat/previous-release`. Docker is required. Payloads stay
in memory and failures report the kind, JSON Pointer and upgrade guidance.

The baseline comes from a release (currently `build-1bf249baeb8b-42575334640-1`): the codegen
extracts the release that the upgrade scenario pins and exports its schemas there. Released clients
decode only the bootstrap reply and IndexedDB cache rows (which hold every display part) with their
strict schemas, so those payloads must match the baseline exactly. Other oRPC results reach clients unvalidated; for them the gate allows added
properties but fails on a removed, renamed or retyped field.
It includes all exported protocol schemas and every oRPC output, including inline
outputs and subscription yields. Names with the same schema share one file, and
`aliases.json` maps the other names to it. Cache envelopes mirror the TypeScript-only types
in `packages/client/src/cache.ts`; update their test schema if those types change.
Zod's JSON Schema export preserves structural constraints, but cannot represent
custom refinements such as replay byte budgets. Existing Zod tests still own those.
The scenario covers tools, pending/answered questions, uploads, subagent replies and
streams, failed turns and rewind. Workflow list replies are covered; creating a
workflow card is left to the workflow tests. This gate checks old-client decoding;
it does not freeze execution semantics or provide a historical payload corpus.

After each release, move `PREVIOUS_RELEASE_COMMIT` to it, run
`bun run codegen:client-protocol-compat`, review and commit the snapshot, and update the release
tag above. Keep the
previous-release snapshot frozen during development. For an intentional breaking
change, first bump the protocol or cache projection version so affected clients
reload or discard old rows, document deployment/rollback in `MIGRATIONS.md`, then
refresh the snapshot from HEAD with `--from-head`. Do not refresh merely to make an incompatible payload pass.

`bun run codegen:client-protocol-compat:check` validates the checked-in schemas and
required payload kinds without comparing them with HEAD. The same integrity test
runs in the normal, non-Docker test suite. Schema differences between releases are
expected; the real payload validation decides compatibility.
