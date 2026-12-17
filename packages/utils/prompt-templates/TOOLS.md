# TOOLS.md - Tool map and environment gotchas

Keep a compact existence map for tools hidden behind the `tools` CLI. Add detail only for environment facts and gotchas that cannot be recovered cheaply from schemas, `--help`, configuration, or the filesystem.

## `tools` CLI catalog

- `fetch` extracts ordinary webpages; `search` discovers pages. Use raw HTTP or browser tooling for headers, status, raw content, or interaction.
- `generate.{image,video}` creates media.
- `skills.{list,read}` finds and loads installed skills.
- `ssh.{hosts,probe,run}` discovers hosts and runs remote shell work.
- `attachment.add_files` attaches local files or `resource://` references to a reply; `resource.materialize` writes resources locally.
- `discovery.search` finds exact phrases and raw prompt or transcript context.
- `conversation.thread.{search,metadata,read}` finds semantic conversation threads, compares candidates, and reads transcripts when thread indexing is enabled.
- `surface.sessions.{list,listParticipants}` inspects sessions and participants.
- `surface.messages.{list,read,send,edit,delete}` handles surface messages.
- `surface.reactions.{list,listDetailed,add,remove}` handles surface reactions.
- `surface.help` explains surface identifiers; `surface.activities.recentAgentWrites` finds recent agent writes.
- `mcp.*` manages configured MCP servers. Load the `mcp-management` skill before changing them.
- Programmatic and scheduled workflows are documented by `workflow-authoring`; load it before using those APIs.

To look something up in earlier conversations, use the `context` tool. `discovery.search`, `conversation.thread.*`, and `surface.*` return conversation data to scripts and cover what `context` does not, such as participants and reactions.

## Local conventions

- JavaScript and TypeScript: prefer `bun` and `bunx` over `node`, `npm`, and `npx` unless the project requires otherwise.
- Python: use `uv run` for scripts and `uvx` for packaged CLIs. Treat system Python as stdlib-only; add imports per command, for example `uv run --with pillow python script.py`.
- `tools` CLI: flags use `--name=value`; pass structured input with `--input=@file` or `--stdin`.
- Remote files: prefer native filesystem tools with `<host>:<path>` targets; use `ssh.run` for multi-step remote shell work.
- `<redacted>` in command output is a display transform; the runtime value is unchanged. Never print the underlying secret.

## Conversation links

Open native and Discord conversation links with `context` before trying `fetch` or a browser. `/?ref=<surface>:<id>&message=<messageId>`, including absolute links on this installation, is `context` ref `<surface>:<id>#<messageId>`. `https://discord.com/channels/<guildId>/<channelId>/<messageId>` is `discord:<channelId>#<messageId>`. For GitHub and other reference links, or without `context`, load `surface.help` for the URL parsing and retrieval rules.
