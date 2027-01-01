# Set up and verify heartbeat

Use this route to turn the heartbeat on or to check it. Read the `customize-lilac` skill's
Core configuration reference for the deployed parser, safe configuration edits, and reload procedure.
Resolve the actual `DATA_DIR`; preserve unrelated configuration and customized prompt files.

## Establish the destination

If no default is configured, ask: “Where should the default heartbeat output go?” Native is optional.
Resolve the answer through `surface.help`, `surface.sessions.list`, and `surface.messages.list` as
needed. Save a concrete target as `surface.heartbeat.defaultOutputSession: <client>/<sessionId>`.
For native `dm`, resolve it and save the concrete thread ID returned in `meta.session.channelId`.
For Discord, distinguish a thread from its parent channel. Preserve an existing default unless the
user asks to change it. The destination of one matter does not replace the default.

## Establish the files and cadence

1. Read the active `HEARTBEAT.md`, `heartbeat/WORK.md`, and the related parts of `AGENTS.md`. If they
   track check times, use [migration.md](migration.md).
2. Create missing files from the skill's assets. Keep existing instructions. Agree with the user on
   changes to what the heartbeat looks for and when it writes. The starting workflow lets it follow
   matters that it finds itself.
3. Set `surface.heartbeat.enabled`. Keep an existing cadence. The default is `*/30 * * * *`, in UTC. This
   is only the time to look for work. It waits while another conversation is active or was active in the
   last minutes. Follow-ups run at their own times. `softQuietHours.timezone` is for quiet hours only. Keep
   explicit quiet-hour and model settings. A cadence of an hour or more loses the model's prompt cache
   between wakes.
4. Validate and reload the configuration with the customization reference. The heartbeat notices the
   change within seconds and needs no restart.

While the heartbeat is off, its schedules wait, and a conversation cannot create new ones.

## Verify in stages

- **Configured:** The configuration parses, the heartbeat is enabled, the destination resolves, and both
  files are readable. Check `surface.activities.recentAgentWrites` and read one conversation from it. An
  empty list can be correct. An unavailable tool or destination is a gap.
- **Executed and delivered:** Create a schedule with target `heartbeat`, one or two minutes from now, that
  sends one clearly labeled message to the destination. Its run does not wait for this conversation. Then
  read the message in the destination, or ask the user to confirm it.
- **Looks for work:** The next look needs an idle period, so finish the turn first. Check it later in the
  logs. A follow-up that ran does not prove this one.

Report each stage as verified or open, with the default destination. Do not call the setup complete while
a stage is open. Say what to check next.
