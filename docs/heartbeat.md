# Proactive heartbeat

The heartbeat is a background session of the agent. It looks for matters that need a follow-up, checks them
later, and sends a message only when something needs you. It keeps its history between wakes. Native is
optional.

It wakes for two reasons:

- **To look for work**, at the times of `surface.heartbeat.cron`. It waits while another conversation is active, and for
  `quietAfterActivityMs` after the last activity. It tidies its schedules, then follows `HEARTBEAT.md`.
- **For a follow-up**, at the time of one of its schedules, also while other conversations are active. If the
  heartbeat is at work itself, the follow-up joins that run. An optional check command can decide that a run is not needed.

A schedule in a conversation is a turn that you see there. A schedule of the heartbeat is silent until it has
something to say. The agent chooses between them from your words: "remind me tomorrow" belongs in the
conversation, and "keep an eye on this" belongs to the heartbeat, which can report to the same conversation. It asks
when your words leave the choice open.

Before it creates a schedule, the agent looks for one that covers the same matter. At each look for work, the
heartbeat merges its duplicates, and deletes a follow-up that it started itself when a schedule in a conversation has
the same purpose. It keeps one that still has something to send. For this it can list the schedules of the native owner, and those of the owner's linked Discord
accounts. It cannot read their notes or change them, and it does not see the schedules of other people.

## Setup

The heartbeat is off by default. In a trusted conversation, say:

> Use the heartbeat skill to set up proactive follow-ups, and verify the setup.

If no default destination exists, the agent asks where messages should go: a Discord channel, a thread, or your
native DM. It then edits the configuration and reports separately what is configured, what ran, and what
arrived.

## Where things are

- The web app shows the heartbeat's schedules in the **Scheduled** view, for the owner only. You can read,
  pause, run, and delete them there. The look for work is not listed, because the configuration owns it.
- Ask in any trusted conversation what the heartbeat follows, or to change or stop it. A reply to one of its
  messages works too.
- `DATA_DIR/prompts/HEARTBEAT.md` has your standing instructions for the look for work.
- `DATA_DIR/prompts/heartbeat/WORK.md` has open matters without a time, with details in `topics/` and ended
  matters in `archive/`.

## Upgrade from Markdown watches

Older versions kept check times in `WORK.md`. If it has matters with a time, the first wake after the upgrade
copies those files to `heartbeat/archive/` and moves each of these matters to a schedule. A wake that fails leaves
the move to the next one. Your `HEARTBEAT.md` stays as it is. To start the move yourself, ask the agent to use the migration reference of the heartbeat skill. See
[MIGRATIONS.md](../MIGRATIONS.md#heartbeat) for a rollback.

## Test it

1. **Follow-up.** Ask: "In two minutes, let the heartbeat send one test message to the default destination."
   It arrives while you keep talking here.
2. **Thread.** In another thread, ask the agent to watch something quietly and report there. The message arrives in
   that thread. On native it does not start another run. Reply to continue.
3. **Quiet check.** Let it watch a source that you control. Change the source, then leave it unchanged. You get one
   message.
4. **Look for work.** Discuss an open matter with a date, and do not ask for a follow-up. After an idle
   period, look in the Scheduled view. The choice is a judgment of the model, so nothing there is not a failure.

## Limits

- Soft quiet hours are instructions for the model, not a block.
- Without a linked Discord account, the heartbeat does not see schedules in Discord conversations, so it can follow a
  matter twice. The list tells it so, and it then reads the conversation first.
- The look for work reads what agents wrote and the messages around it. It does not see all activity.
- The history is compacted at 200,000 tokens, or earlier if the model's limit is lower. Older parts remain only as a
  summary, so facts that must last belong in a schedule's note or a file.
- Wakes less than an hour apart can use the prompt cache of Claude models. A longer cadence reads the whole history
  again each time.
- A heartbeat that is off keeps its schedules. Overdue ones run when you turn it on.

Heartbeat can delegate with the configured subagent permission profiles. Children retain heartbeat's Level 2
callable allowlist and principal-less authority, with the selected profile's restrictions applied as
well. Results return to the heartbeat parent through the existing workflow completion path, including
after recovery. The parent handles watch notifications. Existing depth limits, timeouts, and parent
cancellation apply.
