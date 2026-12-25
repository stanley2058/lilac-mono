# TOOLS.md - `tools` CLI map & environment gotchas

## `tools` CLI catalog

- `fetch` / `search` — extract webpages / web search (use raw HTTP or browser tooling for headers, status, raw bytes, or interaction).
- `generate.{image,video}` — create media.
- `skills.{list,read}` — find and load skills.
- `ssh.{hosts,probe}` — list configured SSH host aliases and probe remote hosts.
- `attachment.add_files` / `resource.materialize` — attach local files or `resource://` URIs to the current reply / materialize resources into cwd.
- `discovery.search`, `conversation.thread.{search,metadata,read}`, `surface.{help,activities.recentAgentWrites,sessions.{list,listParticipants},messages.{list,read,send,edit,delete},reactions.{list,listDetailed,add,remove}}` — scriptable memory/surface APIs (use `context` for normal conversation lookup; use these for participants, reactions, raw prompt/heartbeat search, or cross-channel posts).
- `config.{describe,patch}` — inspect and edit `core-config.yaml` and `mcp-config.yaml`.
- `mcp.*` — manage MCP servers. Load the `mcp-management` skill first.
- `workflow.{definition,run,trigger}.*` — programmatic and scheduled workflows. Load the `workflow-authoring` skill first.

## Environment conventions

- JS/TS: prefer `bun` / `bunx` over `node` / `npm` / `npx`.
- Python: use `uv run` (e.g. `uv run --with pillow python script.py`) and `uvx`; treat system Python as stdlib-only.
- Find files by name with `rg --files -g '<glob>'` in `bash`.
- `tools` CLI: `--flag=value`, `--input=@file`, or `--stdin`.
- Remote hosts: use native `bash`/`read`/`edit`/`patch` with `cwd="<host>:<path>"` (`path="<host>:<path>"` on `grep`). For silent commands exceeding 3m, run local `ssh` in a background job when both trusted local Bash and background jobs are available.
- `<redacted>` in output is display-only (runtime value unchanged); keep secrets out of output.

## Conversation links

Open native/Discord links with `context` before `fetch` or a browser:
- `/?ref=<surface>:<id>&message=<messageId>` (including absolute URLs here) -> `<surface>:<id>#<messageId>`
- `https://discord.com/channels/<guildId>/<channelId>/<messageId>` -> `discord:<channelId>#<messageId>`
- GitHub or other links (or without `context`): load `surface.help`.
