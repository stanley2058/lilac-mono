# Migrate heartbeat notes

Older versions tracked every check time in Markdown, and each wake read those files. Now a matter with a
time is a schedule of the heartbeat. Core asks the first wake after the update to move them. Use this
procedure when that wake did not finish, or when the install still has an `inbox/`. It can run again
safely.

1. Copy `HEARTBEAT.md`, `heartbeat/WORK.md`, `heartbeat/topics/`, and a pending `heartbeat/inbox/` to a
   new directory in `heartbeat/archive/`. Going back to an older Core needs this copy.
2. List the heartbeat's schedules. An earlier attempt may have created some.
3. For each open matter with a check time and without a schedule, create one with target `heartbeat`. Put
   the whole matter in the note: source references, authorization limits, destination, last finding that
   was sent, findings not yet delivered, and when to stop. An overdue check is due a few minutes from
   now. Do not invent dates or recipients. "Here" in an old note means its original thread; if you
   cannot find that, ask the user.
4. After the schedule exists, remove the matter from `WORK.md` and delete its topic file.
5. Keep matters without a time in `WORK.md`. Add those of an old inbox there, or as schedules. Keep
   useful outcomes of ended matters in `heartbeat/archive/`.
6. Keep the user's own instructions in `HEARTBEAT.md`. Offer to remove steps about check times, wake
   summaries, or an inbox from it and from `AGENTS.md`. The wake message already replaces them.
7. Check that each open matter is in exactly one place and keeps its destination.
