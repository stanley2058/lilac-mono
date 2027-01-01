---
name: heartbeat
description: Set up or verify the heartbeat, watch something quietly in the background, and keep its follow-ups current. Use on heartbeat wakes, when a conversation identifies a later check, or when the user replies to a heartbeat update, resolves or corrects an ongoing matter, changes a commitment, or refers to ongoing work missing from context.
---

# Heartbeat

The heartbeat is a background session of yours. It keeps its history between wakes, and the user does
not see it. It sends a message only when something needs the user. It wakes for two reasons:

- **Look for work.** At the times of `surface.heartbeat.cron`, while no other conversation is busy, it
  tidies its schedules, as the wake message says, and follows `HEARTBEAT.md` to find matters that need a
  follow-up.
- **Follow-up.** At the time of a schedule that you created with the `schedule` tool and
  `target: "heartbeat"`. The schedule's note says what to do. It can arrive while you do something else:
  do it then, and finish the other work after it.

A matter that you can date or poll is a schedule: you can name the next check, or a command or a look at
a page can tell. `heartbeat/WORK.md` holds only the others, such as "once I have chosen a vendor". It is
read when the heartbeat looks for work, so nothing in it happens on time.

## Choose a route

- To turn the heartbeat on, verify delivery, or change its default destination, read
  [references/setup.md](references/setup.md).
- If `WORK.md` or its topic files still hold check times, or the install has an `inbox/`, read
  [references/migration.md](references/migration.md). The first wake after the update normally does this.
- To follow something, or to change what you follow, use the sections below.

## Follow a matter

1. Look in `heartbeat/archive/`. A matter that the user stopped stays stopped until they ask for it again.
2. If you can neither date nor poll the matter, add it to `WORK.md` or update its entry there, with what
   would make it continue. If the user asked for it, tell them that nothing in it happens on time, or at
   all while the heartbeat is off. Skip the other steps.
3. Choose where it runs. If the user's words leave the choice open, ask. In the heartbeat, everything runs
   there. If the heartbeat is off, the tool says what to do.
   - The conversation, which is the default target of `schedule`: reminders, recurring tasks, and "tell me
     here when X". The user sees each run.
   - The heartbeat: "keep an eye on X", also when its updates come here, whatever else should stay quiet or
     report elsewhere, and matters that you found yourself.
4. Look for an existing one: `schedule` with action `list` and `all: true`. The tool says when a schedule
   covers a matter and what to do then. In the heartbeat, the wake message says it. Look in `WORK.md` too,
   and when an entry can now be dated or polled, create its schedule before you remove it.
5. Write a note that stands alone. Include the goal and why it matters, who asked (the user or you) and
   the source message, what to check and how, the last known state, when to tell the user, where to send
   it, and when to stop.
6. Choose the time. Use `cron` or `everyMinutes` for a steady rhythm. Use `at` when each check decides
   the next one; that run then gives the schedule a new time. Add a `check` command when a command can tell
   that nothing changed, and `expiresAt` when the matter has an end.
7. When you answer the user's request, tell them what you follow, where updates go, and the next check.

"Here" in a request for updates means this concrete thread. Resolve aliases with the surface tools and put the
client and session ID in the note. Without a destination, the configured default applies. If the chosen
destination is unavailable, keep the finding in the note and settle it with the user.

Access to a source does not make every topic in it the user's responsibility. Offer to follow a matter
when a later check could change what the user does.

## When the user answers or corrects something

1. Find the matter as in step 4 above. If the message is a reply to an update you do not recognize, read
   it and its source with the surface tools. Ask only if it stays unclear.
2. Accept what the user says about their own actions. Being done and wanting no more updates both end it.
   Keep a correction or preference to the matter it was about.
3. Update the record before you finish the turn: edit the schedule's note or time, or delete the schedule.
   For a matter without a time, edit `WORK.md`. If that fails, say that the update is still open.
4. A matter that the user stopped stays stopped until they ask for it again.

## Keep the records current

- A note is a snapshot, not a log. Replace outdated facts. Keep the last finding that you sent, and any
  finding that you could not deliver.
- `WORK.md` has one short entry for each open matter without a time, with what would make it continue.
  Put long details in `heartbeat/topics/<topic>.md` and link to them.
- When a matter ends, delete its schedule or its entry and topic file. Save a short outcome in
  `heartbeat/archive/<topic>.md` only if it prevents repeated work or explains a decision, which includes
  matters that the user stopped.
- Read a file again before you edit it, and leave other matters as they are.

`HEARTBEAT.md` and `WORK.md` belong to the user, who can change them through conversation. Their
starting versions are in [assets](assets/HEARTBEAT.md). Put a lesson in the note of its matter. Make it a
standing instruction only after feedback or repeated evidence. Silence is not a preference.
