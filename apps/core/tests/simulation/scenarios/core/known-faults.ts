import type { Generation } from "../../engine/simulation";
import { leftovers, MARKER } from "../../models/redis-leftovers";
import type { ModelCall } from "../../models/language-model";
import type { SubagentPrompt } from "../../models/subagents";
import type { Cancel, CoreState, JobState, Message, Request, RunRequest, RunState } from "./state";

/** Core writes it before it reads the journal. When that fails, it throws the journal away and logs nothing. */
const PREPARES_JOURNAL = "request-delivery.db INSERT agent_run_wal_metadata";
const LOOK_FAILED = "router suppression hook failed; proceeding";
/** A start waits at most a minute for a lease of its predecessor. */
const STARTS_WITHIN_MS = 2 * 60_000;

/**
 * Faults of the product that are not fixed. They end so many cases that they would hide others, so a case
 * excuses them. Remove one here with its fix.
 */
export const KNOWN_FAULTS: ReadonlySet<string> = new Set([
  // The reply to a publication comes after its claim has run out, and the runner has taken the request by then. Core
  // looks again only at requests that wait, so Redis keeps the receipt of this one for good.
  "receipt-outlives-its-request",
  // A read that arrives after its consumer was removed puts the name of the consumer back, and nothing removes it.
  "unregistered-consumer-stays",
  // A job that ignores SIGTERM ends 2 s later. Core gives its runs 3 s before that, so it has used up its 5 s then, and is
  // forced to exit before it has stopped. It waits as long for a job that a slow host has not even started.
  "deaf-job-outlasts-the-stop",
  // A stopping Core waits for the files of messages that it still downloads, and does not break them off. A slow one takes
  // longer than the 5 s of a stop, so Core is forced to exit before it has closed its databases.
  "download-outlasts-the-stop",
  // The router asks the workflows whether a message answers one of them. When their database fails once, it goes on as if
  // none had taken the message, so the message can answer a workflow and get an answer of the agent as well.
  "failed-look-answers-twice",
  // The download of a file breaks off, and the blob storage refuses to take it. Core then cannot cancel the download, and
  // takes that for a defect of its own.
  "refused-download-is-a-panic",
  // Core wakes a session in reply to the message for which the job was started. When that message is deleted, nobody hears
  // of the end of the job.
  "job-of-deleted-message-wakes-nobody",
  // A message can join a request that has just ended, or that ended before Core started and whose old events the
  // router still reads. The runner runs the request again and answers, but cannot store it a second time. The
  // first answer can stay unfinished in the chat.
  "ended-request-runs-again",
  // After a lost reply of Redis, the router hears of the start of a request after its end, and takes the request for
  // running from then on. A reply to its answer waits for that end, and is in no request.
  "late-start-holds-replies",
  // An error that ends Core while it starts stops what has started so far, and the start goes on without it. So a runner
  // without questions, for example, can finish a run that waits for one.
  "failed-start-goes-on",
  // A stopping Core takes no event of its adapter any more, but stays connected to Discord until its runs have ended.
  // What users write or cancel in that time is gone.
  "stopping-core-hears-nothing",
  // Core connects to Discord before its router subscribes, and the router works before the runner subscribes. The very
  // first subscription of each, or the first one after Redis has lost its data, begins with what comes after it. So a
  // new installation never answers what users write while it starts.
  "first-subscription-starts-late",
  // When the session with the gateway of Discord ends, Core begins a new one, and asks for nothing that was written in
  // between, or that the old one had not delivered yet.
  "message-in-lost-session-is-dropped",
  // The router tries five times within half a minute to make a request of a message. Discord does not answer for longer
  // than that, so Core gives up on the message, and tells nobody.
  "message-is-given-up-in-an-outage",
  // Redis loses the writes of about its last second when it is killed. A message that was among them is gone, and nobody
  // tells its user, because Core looks for no message that it has already published.
  "message-lost-by-redis-is-forgotten",
  // The same happens to what the runner had published of an answer. The request has ended, so its user waits for ever.
  "output-lost-by-redis-is-missed",
  // The runner takes a request, and Redis loses it before Core has the reply to its publication. The client publishes it
  // again under another ID. Core has stored the first one, takes the second for a foreign one, and cannot start any more
  // until somebody deletes what Redis remembers of it.
  "republished-request-stops-core",
  // The router reads its database before it makes a request of a message. When that fails once, it sets the event of the
  // message aside for an operator, and tells nobody. No later Core looks at it.
  "failed-message-is-parked",
  // The router collects what users write in a row before it makes a request. When the database fails once at that moment,
  // only a log line tells of it. Redis has the events as done, so no later Core reads those messages.
  "failed-batch-is-dropped",
  // When the database refuses the end of a request once, only a log line tells of it or none at all. The request stays
  // open, and Core ends it at its next start. A rewind in the web client that fails halfway waits for that too, and its
  // conversation refuses every message until then.
  "failed-write-waits-for-a-start",
  // Core ends after the runner has finished an answer and before the chat has it. The chat never gets it, and the next
  // prompts have neither that answer nor the message that it was for.
  "message-of-lost-answer-is-forgotten",
  // Redis replies to the relay after the lease of the event that starts an answer. The relay has the event twice then,
  // and posts the whole answer twice. The same happens a minute after a crash, when Core had not acknowledged that event.
  // When Core still knows the message of the answer, it writes the answer into that again, so only a file is there twice.
  "late-event-doubles-answer",
  // An event that the adapter cannot publish, because Redis is gone for longer than its client waits, is only logged.
  "unpublished-event-is-dropped",
  // A starting Core throws away the stored progress of a run that has taken in a second prompt, or whose session
  // has another run that began. The run begins again and repeats its tools.
  "progress-is-discarded-at-startup",
  // A run that goes on after a crash stores only what it did since then, unless Core still knows where the input of
  // the run ended. Later prompts then have its answer without the tools that ran before the crash. Core does not know it
  // after a compaction either, so they lack the summary too.
  "early-work-is-not-stored",
  // When Redis is gone for longer than its client waits, the subscription of the runner ends. Only a log line tells
  // of it, so Core goes on without a runner until somebody restarts it.
  "runner-stays-deaf",
  // A subscription that has ended gives its connection back, but goes on to maintain itself. When that fails, it closes
  // the connection, which another subscription can have by then. One that starts in an outage then waits forever, and
  // Core does not get ready until somebody restarts it.
  "ended-subscription-closes-another",
  // A Core that cannot start stops what has started, and only then ends its process. Its client for Discord can be in the
  // middle of a new connection. It then closes that twice at once, so it waits forever for the first close and connects
  // again. Core neither gets ready nor ends, until somebody restarts it.
  "failed-start-waits-for-discord",
  // The same happens to the relay while it reads the output of a request. The answer then never reaches the chat.
  "output-is-read-no-further",
  // A run has published its last text, but its end is not stored when Core ends. It goes on in the next life, for example
  // with the end of a job. When the relay has not handled the earlier start of its answer yet, it takes the earlier text
  // for the end, and the chat never gets the rest.
  "earlier-text-ends-answer",
  // An edit that Discord takes only after its client has given up waiting and sent others puts the older text back. The
  // relay does not look at the message again.
  "late-edit-replaces-answer",
  // A piece of an answer that a crashed Core sent can reach Redis after its successor has begun the answer again. The
  // relay adds it to the new text, and takes the shorter last text for the rest of the answer.
  "late-text-is-appended",
  // A cancel acts on the run that Core works on when it comes. After a crash or a lost reply of Redis, the request or
  // a message that had joined it can still wait for its next delivery, and then runs as if nobody had cancelled it.
  "cancel-misses-what-waits",
  // A cancel of a message ends the active run when the conversation before its prompt has that message, although the
  // message has a request of its own. That one goes on, and the user of the other one gets no answer.
  "cancel-hits-another-request",
  // Discord can say that it is ready after Core has disconnected from it. Core then sets its status, and nobody
  // handles the refusal. The real process logs it and goes on.
  "status-is-set-after-disconnect",
  // When Core shortens the conversation before a prompt, it joins what a user wrote in a row and keeps only the beginning
  // of that. A message in the rest that joins the run later counts as read, because the full conversation has it. No
  // model ever sees it.
  "joined-message-is-cut-off",
  // Redis has lost the entry that Core is working on in a restart. Core takes that for a defect of its own and ends.
  "lost-delivery-is-a-panic",
  // A steer ends an answer with what is there and begins another message for the rest. When the model says nothing more,
  // the user gets a second message that says "<empty_string>", or none, and the first one never becomes a finished
  // answer. In a silent preview, nobody is notified of it.
  "steered-answer-ends-empty",
  // A runner tries twice to publish an answer that it has finished. If Redis takes neither, the answer stays in the
  // store, and its user waits until Core starts again for another reason.
  "finished-answer-waits-for-a-start",
  // A run starts with the ends of jobs that no run has marked as told. The history that it got can have one already,
  // from a run that was cancelled or cut off while a model read it. The runner compares with an empty history.
  "unread-job-news-comes-again",
  // The end of an await job belongs to its session, not to its request. After a restart another request of the session can
  // take it first, and the one that waits for the job then ends without it.
  "job-news-goes-to-another-request",
  // Core marks the end of a job as told once a model has read it, although the stored progress of the run does not have
  // it yet. When Core ends in between, the run goes on without the end of its job, and nobody is ever told of it.
  "told-job-news-is-lost-by-a-restart",
  // A run that a job has woken and that says nothing stores all of the history that it got as its own turn. A later
  // message gets that turn in addition to the history of the chat, so its prompt has the earlier work twice. If Core
  // then goes on with it after a restart, it refuses the repeated tool calls and the request fails.
  "woken-run-repeats-the-history",
  // Nobody awaits the event that takes back text of an answer, for a reply that is skipped or a model that is asked
  // again. When Redis is gone for longer than its client waits, the error ends Core.
  "failed-text-reset-ends-core",
  // A run that goes on after a restart no longer knows the message that it works for. A service job that it starts
  // then has no message to answer, and Core never wakes the session when it ends. One wake is for all jobs of a session,
  // so the ends of later jobs wait as well.
  "job-of-resumed-run-wakes-nobody",
  // A run that Core has started to tell of a job can fail. Core then sends the same wake again, whose request has ended.
  "failed-wake-is-not-repeated",
  // Core can wake a session only when that has a transcript. A first request that is cancelled after a crash, before its
  // run goes on, leaves none, so nobody hears of the end of a service job that it had started.
  "job-of-cancelled-run-wakes-nobody",
  // A question can have several parts. When Discord refuses to show the next one, for example because the answer to
  // the one before came later than 3 s after the press, the question is cancelled and the whole request fails.
  "late-answer-fails-request",
  // Core tries once to take the buttons off the card of a question that has ended. When it ends before that, or when
  // Discord cannot be reached, or refuses because the answer to the press comes too late, they stay for ever and do
  // nothing. The same happens when Core has ended before it heard that Discord has the card.
  "ended-question-keeps-buttons",
  // Core sends the card of a workflow run again when it has not heard that Discord has the first one: after a crash,
  // after its client has given up waiting, or when it could not store that. The first card stays as it is, with buttons
  // that do nothing. A question can have several cards for the same reason.
  "card-is-sent-twice",
  // As with an answer, a delayed edit can put an older state back on the card of a workflow run. Core compares the card
  // only with what it has sent, so a run that has ended can offer its buttons for ever.
  "late-edit-replaces-card",
  // A starting Core looks after the card of a run that has ended only when it last changed the card before the end. When
  // both were in the same millisecond, and Core crashes before it shows the end, the card keeps its older state.
  "card-changed-at-the-end-is-stale",
  // Before Core changes the card of a run, it looks whether the card is still there, and stores that as a change of the
  // card. When Core ends before it shows that the run has ended, no later start looks after the card again.
  "checked-card-seems-current",
  // Core gives new buttons to a card whenever the run changes, and when it starts. The press of an old one that is
  // still on its way to the workflow is then refused. Its user has read that Core received it.
  "press-of-old-button-is-refused",
  // A resume tells the engine to send the prompt of the agent again when no runner holds the request at that moment.
  // After a restart the runner goes on with the request by itself. The engine then refuses its result, and the run
  // waits until its agent has been idle for ten minutes. A clock that jumps an hour ahead has the same effect, because
  // the engine then takes the runner for gone.
  "resumed-run-loses-its-result",
  // In an active channel the router collects what is written in a row for one request, whose prompt has only the last eight
  // messages. No model reads the ones before, and nobody tells their users.
  "long-batch-loses-its-start",
  // When the last message of such a burst is a reply, the prompt has the messages that it replies to in the place of the
  // channel. The other messages of the burst are read by nobody.
  "reply-hides-its-batch",
  // A message with a file joins a run, whose history then has the file itself in the place of the link to it. A later prompt
  // does not recognize the message in that history, and has it once more. So does one with a file that began such a run.
  "joined-file-is-repeated",
  // In an active channel a prompt has what the chat says at that time: also messages that have a request already or
  // have answered a workflow, and messages whose events the router still has to read and then makes another request of.
  "answered-message-is-routed-again",
  // A cancel from the menu of a message finds only requests. A message that the router still keeps, because it waits
  // for more or is about to make the request, gets its request all the same, although the user was told otherwise. The
  // relay can read the cancel after that request has begun. Then the run goes on, but its answer never gets to the chat.
  "cancel-misses-waiting-message",
  // The same cancel does not find a run by an answer to it, nor by a message that has joined it since it began. The run
  // goes on, although the user was told otherwise. The Cancel button of the answer works.
  "menu-cancel-misses-its-run",
  // Core ends after Discord has created a message and before Core hears of it. No later Core knows that message, so it
  // stays: unfinished, and with a Cancel button that does nothing. The next life of Core writes a new one.
  "message-of-ended-core-stays",
  // Discord has created the first message of an answer, but each of its replies comes after Core has stopped waiting for
  // it. Core gives up on that message and writes the answer in a new one, so the first one keeps its Cancel button.
  "unheard-message-stays",
  // Core ends after the runner has finished an answer and before the relay has written its end. The next life does
  // not go on with a request that has ended, so the message keeps its sign of streaming and its Cancel button. The end can
  // also be older: when a stop comes between it and the answer, the next life begins that, and ends before it has the end.
  "answer-of-ended-core-stays-open",
  // The next life of Core makes the last message of an answer its preview again, with a Cancel button, and ends too. The
  // one after it begins with a new message, and this one stays as it is.
  "first-message-keeps-its-button",
  // The same message moves the answer after a part of the text is there. The final messages have only the rest. What came
  // before stays in the preview above, which nobody is notified of and which shows only the end of a long text.
  "moved-answer-loses-its-start",
  // An answer that moves below a message that joined it has no text yet, and only shows what its agent does. What stays
  // above says for ever that the agent is at work.
  "moved-status-stays",
  // When an answer moves below a message that joined it, or ends with a cancel, one edit takes its Cancel button away.
  // Discord does not take that edit, and Core does not try again. What that edit would have added to the text is lost.
  "moved-answer-keeps-its-button",
  // A restart puts a run back into the queue. When a user cancels it there, nothing in Core follows its answer yet, so
  // the message that an earlier life of Core has begun stays as it is, with a Cancel button that does nothing.
  "queued-cancel-leaves-its-answer",
  // A preview shows another text than the one that a cancel replaces with "Cancelled.". When the agent has taken back
  // what it had said, the preview has no text, so Core changes nothing. The old text stays, with its sign of streaming.
  "cancel-leaves-withdrawn-text",
  // Discord does not delete the preview of an answer that has ended, and Core does not try again.
  "ended-preview-stays",
  // Redis stores the file of an answer twice when its reply is lost and the client sends the entry again. The answer
  // then has the file twice.
  "file-is-sent-twice",
  // A message joins a request while its run still waits, for example for a slow file of another message. The agent starts
  // with that message alone, and the run fails when it begins: "Agent is already processing". All its messages get none.
  // The agent goes on all the same, next to the one of the next request. When the message with the file had joined a run
  // that goes on after a crash, the run completes, and nobody ever reads that message.
  "joining-message-starts-the-run",
  // Redis is gone or full when a run begins, so the event is lost that starts the reply. The run fails and publishes its
  // error, but nothing reads it, so its user never hears of it. What an earlier life has shown of the answer stays.
  "failed-run-is-not-announced",
  // A message that joins a request keeps its own identity, which is not the one that the ID of the request names. A
  // Core that starts takes this for a forged one, so a run that begins with such a message is restricted: its agent
  // cannot read or change files, and its commands run in the sandbox. The cancel of a request does the same to it when
  // Core restores the cancel first.
  "joined-message-is-restricted-after-start",
  // A crash or a stop cuts off a tool. The next Core tells the model so, but nobody else: the output of the request has the
  // start of the call and never its end, so the reply shows the tool as running until the answer replaces it. The same
  // happens when Redis does not take the end of a call, which Core only logs.
  "interrupted-tool-seems-to-run",
  // An agent can attach a file, say that it does not answer, and go on because another message came or a subagent that
  // it waited for has ended. The preview is discarded for that, and with it the file, though the tool has told the agent
  // that the reply has it.
  "skipped-answer-drops-its-file",
  // When Core ends before it acknowledges that a request runs, Redis delivers that event again after the one of its end.
  // The heartbeat then waits for this request, and does not run any more until Core starts again. The same happens when
  // Redis loses the event of the end.
  "late-event-silences-heartbeat",
  // The relay ends the answer of a cancelled request in the chat. Output that comes meanwhile waits for that, and the
  // relay then waits for the reader of this output. So it never ends, takes no further cancel, and holds up the next
  // stop of Core until its forced exit.
  "cancel-waits-for-its-output",
  // The relay takes a last text that is dated before the event of its reply for the one of an earlier run. Core dates
  // its events by a clock that never goes back, but only until it ends. So when somebody sets the clock back and Core
  // then restarts, the relay passes over the answer of a run that goes on, or that begins in an ended request.
  "clock-set-back-hides-answer",
  // A model breaks off in its answer and Core asks again, but nothing takes back the text that the chat has already.
  // The new text is put behind it. The last text of the run is shorter than both, so the relay takes it for the rest of
  // an answer that goes on after a restart, and leaves the doubled one in the chat.
  "retried-text-stays",
  // A provider that refuses a request can say when to ask again. Core reads that only while the AI SDK asks again. With
  // a second model configured, it waits as long as after any other error, and uses up its tries too early.
  "retry-ignores-the-provider",
  // Core gives up on a tool that says nothing, but first waits until that has stopped. One that does not hear of it
  // keeps its request, and every later message of the session, until Core starts again.
  "deaf-tool-blocks-its-session",
  // A message joins a run that ends, mostly because it fails, before its model has read the message. The router makes a
  // new request of it, but the history that Core stores of that run has it already, so the next prompt has it twice.
  "failed-run-keeps-its-joined-message",
  // A compaction keeps the newest message as it is. After a restart Core takes its own notice of that for it, so what
  // the user has written is only in the summary.
  "restart-notice-hides-newest-message",
  // When Core cannot replay the history of a session to its provider, it hands on the beginning of each message. After a
  // compaction the summary is one of them, so the model gets 240 characters of it and nothing else of the past.
  "handoff-cuts-the-summary",
  // A run stores its messages, and with them the summary of a compaction and the newest message that it kept. When that has
  // a file, a later prompt does not recognize it as the one that the run began with, and has it twice.
  "compacted-file-is-repeated",
  // Before each request to the model, Core counts how long the prompt is. It takes what the provider has said of the
  // request before, and adds what came after the answer to that, but not the answer itself. When that is long and a
  // message joins the run behind it, Core compacts too late, and the provider refuses the prompt.
  "last-answer-is-not-counted",
  // The workflow engine ends Core when it cannot read any more how its agents fare, but not when it cannot read what
  // wakes its runs. It only asks its database four times a second from then on.
  "engine-ignores-its-lost-wakes",
  // The router sends a message to a request that has just ended, and then makes a new one of it. That begins with all
  // that the ended one was about, also when a divider stands between the two.
  "ended-request-crosses-the-divider",
  // The new request also gets the stored turn of the ended one, unless the prompt shows that already. After a compaction
  // that turn is the whole conversation until then, so the prompt has most of it twice.
  "ended-request-brings-its-history",
  // The answer of a request reaches the chat after that of a later one, whose run was compacted. The next prompt begins
  // with that compacted conversation, and has the turn of the late answer behind it. A message that joined the run of
  // the late answer is in both.
  "late-answer-repeats-what-joined",
  // An answer moves below what others have written since. When its run was compacted, the next prompt begins with that
  // conversation and has only what the chat shows below the answer. The messages above it, which the run did not have,
  // are in neither.
  "compacted-answer-hides-older-messages",
  // An answer reaches the limit of the model, so Core adds its own "continue" message and compacts. When a cancel ends
  // the run then, that message stays in the stored history. The next run drops it, but still counts it, so it stores its
  // own work without the first message of that: the result of a tool without its call, or no answer. So does the same run
  // after a crash. When Core restarts in a later run, it takes the history only up to such a result, without the message
  // that the run is for. The message with which Core tells the model of a restart does the same.
  "continue-message-cuts-the-next-run",
  // After a restart, only a run that goes on from its stored progress asks for the results of the subagents that it
  // waited for. When Core has thrown that progress away, or has joined the request to one that never ran, the run waits
  // until the subagent has ended, and then ends without a word of what it found.
  "result-of-awaited-subagent-is-forgotten",
  // A starting Core keeps the subagents of those requests only whose stored progress it goes on from. When it has thrown
  // the progress away, it cancels the subagents, or gives up the results of those that have ended, and then runs the
  // request again. The request never hears of them.
  "subagents-of-repeated-run-are-cancelled",
  // A starting Core keeps the subagents of a request for two minutes, and then cancels them, although the request has
  // not come so far yet that it could take them over. When it does, it never hears of them.
  "subagents-of-late-parent-are-cancelled",
  // A run that cannot publish an event fails, and cancels its subagents. Redis does not take its end either, so the
  // next life goes on with the run. It completes, and never hears of the subagents.
  "subagents-of-failed-parent-are-given-up",
  // A stopping Core breaks off the runs that take too long, and goes on with them in its next life. A subagent whose
  // agent waits for it in the tool call is cancelled then, and the next life gives the same work to a new one.
  "awaited-subagent-is-cancelled-by-a-stop",
  // A run that goes on after a restart can fail to register for its subagents, when Redis is away. Nothing protects them
  // any more then, and the next look for orphans cancels them, although a later life goes on with the run.
  "subagents-of-unregistered-parent-are-cancelled",
  // The engine takes an agent for lost whose runner has shown no life for a minute, as after a restart, and sends its
  // prompt as a new delivery. The runner has already gone on with the first one, so the second joins that run, and the
  // agent has its task twice. The engine refuses its result, which is that of the first delivery, and waits for another
  // until the agent has been idle for too long. For a subagent these are 16 hours, in which its parent waits too.
  "prompt-joins-its-own-run",
  // A database refuses the end of a subagent once, so the engine does not know what became of it and stops its run for a
  // person. Such a run has no card, and Core tells neither its parent nor a person. The parent waits for it over every
  // restart, and with it all later messages of the channel, until somebody cancels the parent.
  "subagent-in-doubt-holds-its-parent",
  // A subagent has answered, and Core ends when it has stored the conversation but no progress of the run. The next life
  // begins the run again, and takes that conversation for one of an earlier run. So the agent has its task twice.
  "repeated-subagent-continues-itself",
  // Core stores the report of a subagent with the conversation, and that the agent has read it only after its answer.
  // When Core ends in between, the next life finds an answer and an unread report. It asks the model to go on from that
  // answer, which the agent refuses, and so the run fails with its work done.
  "read-report-fails-an-answered-run",
  // A stopping Core breaks off the runs that take too long, and forgets which ones when its time is up. A run whose tool
  // ends only after that goes on with its next step. The result of the tool is missing then, so the run fails, and the
  // next life does not go on with it.
  "broken-off-run-fails-in-a-stop",
  // A subagent that has just given its answer takes no message any more, although its run has not ended yet. Core tells
  // its parent that the message has steered it, and drops the message.
  "note-to-ending-subagent-is-dropped",
  // Core notes that an agent has read the report of a subagent before it has stored the conversation with that report. The
  // agent of the next life never hears of it when Core crashes in between, or when it was stopping: then its agents still
  // work, but their conversations are not stored any more.
  "read-report-is-forgotten",
  // The dispatch of a workflow agent keeps its model. When that agent has to start again after the default model was
  // changed, Core asks for the new model, refuses its own request because it is not the old one, and the run fails.
  "changed-model-fails-a-repeated-agent",
  // An agent that waits for its subagents does not notice that its run has been stopped when the cancel itself is held up
  // in Redis: Core stops the model of an agent that lost its claim, and there is none at work. The end of a subagent then
  // wakes the agent, and it asks its model again.
  "waiting-agent-misses-its-stop",
  // A run has taken another message, and a restart puts it back into the queue. When a user cancels it there, Core ends
  // only the run itself. The message stays open until the next start.
  "cancelled-run-keeps-its-messages",
  // A starting router publishes a message again that a request of the earlier Core has. When Redis does not confirm that
  // in time, the router takes its own request for published, although there is none. The runner then has to hand on the
  // messages of a cancelled run, and the router drops them, because it believes that this request has them.
  "unclear-repeat-seems-published",
  // Core stores at once that an agent has put its answer off, and the tool call itself only later. After a crash in
  // between, the history has the call as an interrupted one, and Core adds the one that it stored, because it takes them
  // for two. From then on each request of the channel fails as soon as its agent has used a tool.
  "interrupted-wait-is-repeated",
  // A message to a subagent that ended before it could read the message starts a run of its own. When the limit of runs
  // is reached at that moment, Core only logs that the message is lost. The agent that sent it was told that it arrived.
  "note-is-dropped-at-the-limit",
  // Such a run starts before Core has stored that the message is done with. After a crash in between, the subagent that
  // should have read it goes on and gets it as well, or it gets a second run, so what it asks for is done twice.
  "missed-note-is-given-twice",
  // The runner takes one command after the other. When a message with a file joins a run, it first waits until it has the
  // file, for up to 15 s without a byte. A cancel that comes meanwhile waits too, also that of a run in another channel,
  // which works on and can even complete.
  "slow-file-holds-up-cancels",
  // The model says that it needs no answer, and a new message for the run comes in. The runner takes the silent turn out
  // of the history and puts the message in, but the agent does not count that as read. So the run fails with
  // "uncommitted inputs" after the model has answered, and nobody gets the answer. The same happens whenever the history
  // before such a message changes, and the error can also be that a commit "skips an earlier input".
  "steer-after-a-silent-turn-fails-its-run",
]);
/** Core shows the end of a long answer after this, until the messages with all of it are there. */
export const CUT = /^\.\.\./u;
/** What the AI SDK says of a prompt with a tool call that has no result. */
const LACKS_A_RESULT = /Tool results? (?:is|are) missing for tool call/u;
/** A stopping Core ends itself after this. */
const FORCED_EXIT_AFTER_MS = 5_000;
/** How many messages Core gives to a prompt for an active channel. */
const PROMPT_MESSAGES = 8;
const DISCARDS: ReadonlySet<string> = new Set([
  "invalid-retained-delivery",
  "duplicate-active-session",
]);

export function isLateStatus(rejection: unknown): boolean {
  if (!KNOWN_FAULTS.has("status-is-set-after-disconnect")) return false;
  return (
    rejection instanceof RangeError &&
    /^Shard \d+ not found$/.test(rejection.message) &&
    rejection.stack?.includes("applyConfiguredPresence") === true
  );
}

/** Whether an error comes from a download that broke off while the blob storage refused it. */
export function isRefusedDownload({ blobs }: CoreState, rejection: unknown): boolean {
  if (!KNOWN_FAULTS.has("refused-download-is-a-panic") || !blobs?.failures) return false;
  return rejection instanceof Error && rejection.message === "Resource cache fill rejected";
}

/** Whether a job that ignores SIGTERM has held up the end of this life of Core. */
export function isHeldUpByJob({ processes, host, stopping }: CoreState, core: Generation): boolean {
  const asked = stopping.get(core);
  if (!KNOWN_FAULTS.has("deaf-job-outlasts-the-stop") || !asked) return false;
  if (host?.sessionsOf(core).some((session) => session.isStartingCommand)) return true;
  return (processes?.all ?? []).some(
    ({ generation, program, endedAt = Number.POSITIVE_INFINITY }) =>
      generation === core && !program.heedsSigterm && endedAt > asked.at,
  );
}

/** Whether this life of Core has ended before a download that it waited for. */
export function isHeldUpByDownload({ chat, stopping }: CoreState, core: Generation): boolean {
  if (!KNOWN_FAULTS.has("download-outlasts-the-stop") || !stopping.has(core)) return false;
  return chat.cdn.downloads.some(
    ({ generation, endedAt }) => generation === core && endedAt === undefined,
  );
}

/** Whether the router could not learn that a workflow has taken a message. */
export function isTakenUnheard({ logs }: CoreState, writtenAt: number): boolean {
  if (!KNOWN_FAULTS.has("failed-look-answers-twice")) return false;
  return logs.some(({ message, at }) => message === LOOK_FAILED && at >= writtenAt);
}

/** Whether this life of Core takes no requests and no cancels any more. */
export function isDeaf(state: RunState, core: Generation): boolean {
  return KNOWN_FAULTS.has("runner-stays-deaf") && state.deaf.has(core);
}

/** Whether Core starts forever, because one of its subscriptions had ended before it was ready. */
export function isStuckInItsStart({
  core,
  live,
  ended,
  troubledUntil,
  simulation,
}: CoreState): boolean {
  if (!KNOWN_FAULTS.has("ended-subscription-closes-another")) return false;
  if (!core?.alive || live?.generation === core) return false;
  const [first] = ended.filter(({ generation }) => generation === core);
  return (
    first !== undefined && simulation.now > Math.max(first.at, troubledUntil) + STARTS_WITHIN_MS
  );
}

/** Whether Core could not start, and does not end either, because it is still connected to Discord. */
export function isStuckInItsEnd({
  chat,
  core,
  failedStarts,
  troubledUntil,
  simulation,
}: CoreState): boolean {
  if (!KNOWN_FAULTS.has("failed-start-waits-for-discord") || !core?.alive) return false;
  const failedAt = failedStarts.get(core);
  if (failedAt === undefined || chat.gateway.sessionOf(core) !== "open") return false;
  return simulation.now > Math.max(failedAt, troubledUntil) + STARTS_WITHIN_MS;
}

/** Whether Core has stored an answer that it finished, and only its next start publishes it. */
export function keepsAnAnswer({ records }: RunState): boolean {
  if (!KNOWN_FAULTS.has("finished-answer-waits-for-a-start")) return false;
  const finished = records.read(
    `SELECT 1 FROM agent_run_wal_heads AS head
     JOIN agent_run_wal_events AS event ON event.request_delivery_id = head.request_delivery_id
       AND event.sequence = head.checkpoint_sequence
     WHERE head.state = 'active' AND event.payload_json LIKE '%"finishedReply":%'`,
  );
  return finished.length > 0;
}

/** Whether the router has dropped the message for a request that it only believes to exist. */
export function isInUnmadeRequest(
  { requests, unclearRepeats }: CoreState,
  { channel, outcome, endedAt }: Request,
): boolean {
  if (!KNOWN_FAULTS.has("unclear-repeat-seems-published")) return false;
  if (outcome?.code !== "target-ended") return false;
  return unclearRepeats.some(
    ({ deliveryId, generation }) =>
      requests.get(deliveryId)?.channel === channel && endedAt! >= generation.startedAt,
  );
}

/** Whether a user has cancelled a run in the queue, and a message that joined it in an earlier life stays open. */
export function keepsCancelledInput({ requests }: CoreState, life: Generation): boolean {
  if (!KNOWN_FAULTS.has("cancelled-run-keeps-its-messages")) return false;
  const all = [...requests.values()];
  return all.some(
    (cancelled) =>
      cancelled.outcome?.code === "cancelled-while-queued" &&
      cancelled.queue === "prompt" &&
      cancelled.recorder !== life &&
      cancelled.endedAt! >= life.startedAt &&
      all.some(
        (other) =>
          other.requestId === cancelled.requestId &&
          other.recorder !== life &&
          other.queue !== "prompt" &&
          !other.outcome,
      ),
  );
}

/** Whether a database has refused something in this life of Core, which only the next one does again. */
export function hasFailedWrites({ failedStatements }: Generation): boolean {
  return KNOWN_FAULTS.has("failed-write-waits-for-a-start") && failedStatements.length > 0;
}

/** The events that change what is shown of an answer while it is written. */
const TEXT_EVENTS: ReadonlySet<string> = new Set([
  "evt.agent.output.delta.text",
  "evt.agent.output.text.reset",
]);

/** Whether a cancel has left what the agent had said and then taken back. */
export function isLeftByCancel(state: CoreState, requestId: string): boolean {
  if (!KNOWN_FAULTS.has("cancel-leaves-withdrawn-text")) return false;
  if (state.parameters.output !== "preview" || !state.cancelled.has(requestId)) return false;
  const last = state
    .outputEvents(requestId)
    .findLast(({ fields }) => TEXT_EVENTS.has(fields.type ?? ""));
  return last?.fields.type === "evt.agent.output.text.reset";
}

/** Whether a user has cancelled the request before a restarted Core went on with it. */
export function isCancelledInTheQueue({ requests }: CoreState, requestId: string): boolean {
  if (!KNOWN_FAULTS.has("queued-cancel-leaves-its-answer")) return false;
  return [...requests.values()].some(
    (request) =>
      request.requestId === requestId &&
      request.queue === "prompt" &&
      request.outcome?.code === "cancelled-while-queued",
  );
}

/** Whether Core could not publish that text of an answer is taken back. Bun ends a process that leaves an error alone. */
export function isFailedTextReset(error: unknown): boolean {
  if (!KNOWN_FAULTS.has("failed-text-reset-ends-core") || !(error instanceof Error)) return false;
  return error.name === "AgentOutputPublishFailed" && Reflect.get(error, "label") === "text reset";
}

/** Whether an error says that Redis no longer has what it has delivered. */
export function isLostDelivery({ redis }: Pick<CoreState, "redis">, error: unknown): boolean {
  if (!KNOWN_FAULTS.has("lost-delivery-is-a-panic") || redis.restarts === 0) return false;
  return (
    error instanceof Error && error.message.startsWith("Managed Redis delivery state is invalid: ")
  );
}

/** What Core has left in Redis for good. Whether it trims the topics is a matter of the `delivery` scenario. */
export function leftInRedis(state: CoreState): readonly string[] {
  const open = state.rows().filter((row) => row.state === "prepared");
  const left = leftovers(state.redis, {
    keptTopics: "all",
    keptConsumers: KNOWN_FAULTS.has("unregistered-consumer-stays") ? "unregistered" : undefined,
    keepsReceipt: (id) =>
      KNOWN_FAULTS.has("receipt-outlives-its-request") && !open.some((row) => row.id === id),
  });
  const core = state.core;
  if (!core || !isHeldUpByCancel(state, core)) return left;
  return left.filter((text) => !/ is pending in \S+:relay:cmd_request$/u.test(text));
}

/** Lets an operator delete what keeps Core from starting. */
export function repairPublications(
  { redis, simulation }: Pick<CoreState, "redis" | "simulation">,
  error: unknown,
): void {
  if (!KNOWN_FAULTS.has("republished-request-stops-core") || redis.restarts === 0) return;
  const { keyspace } = redis;
  const markers = keyspace.keys().filter((key) => key.includes(MARKER));
  if (markers.length === 0 || !String(error).includes("did not match the live fenced claim"))
    return;
  keyspace.run("DEL", markers);
  simulation.note("somebody deletes the open publications from redis");
}

/** Whether this life of Core works although it began to stop before it had started. */
export function isFailedStart(state: CoreState, core: Generation): boolean {
  if (!KNOWN_FAULTS.has("failed-start-goes-on") || !state.stopping.has(core)) return false;
  return state.live?.generation !== core;
}

/**
 * Whether this answer to the end of a question is lost with the life that crashed after it. The next life has failed to
 * start, has no questions, and so ends the run with the answer that its model had given before.
 */
export function losesItsQuestion(state: CoreState, { writer }: Request, answer: string): boolean {
  return writer !== undefined && isFailedStart(state, writer) && / after question-\d/u.test(answer);
}

/** Whether this life of Core no longer takes what Discord tells it. */
export function isHeardByNobody(state: CoreState, core: Generation): boolean {
  return KNOWN_FAULTS.has("stopping-core-hears-nothing") && state.stopping.has(core);
}

/** Whether the relay of this life of Core can wait for ever for the output of a request that somebody cancelled. */
export function isHeldUpByCancel(state: CoreState, core: Generation): boolean {
  if (!KNOWN_FAULTS.has("cancel-waits-for-its-output")) return false;
  // Redis can deliver the cancel again to a later life of Core.
  const isTakenHere = (cancelled: string): boolean =>
    [...state.requests.values()].some(
      ({ requestId, queue, endedAt }) =>
        requestId === cancelled && queue === "interrupt" && (endedAt ?? 0) >= core.startedAt,
    );
  return [...state.cancelled].some(
    ([requestId, cancel]) =>
      (cancel.core === core || isTakenHere(requestId)) && state.outputsOf(requestId).length > 0,
  );
}

/** Whether the relay does not get all of what the runner publishes for the request. */
export function isUnread(state: CoreState, requestId: string): boolean {
  const isLost = state.lostOutputs.has(requestId);
  if (isLost && KNOWN_FAULTS.has("output-lost-by-redis-is-missed")) return true;
  return KNOWN_FAULTS.has("output-is-read-no-further") && state.unread.has(requestId);
}

/** Whether the last text of a request is dated before the reply that it belongs to. */
export function isDatedTooEarly(state: CoreState, requestId: string): boolean {
  if (!KNOWN_FAULTS.has("clock-set-back-hides-answer")) return false;
  const last = state.outputsOf(requestId).at(-1);
  const begun = state.repliesTo(requestId).at(0);
  return last !== undefined && begun !== undefined && last.at < begun;
}

/** Whether the chat has the text with which an earlier life of Core had ended the answer. */
export function endsWithEarlierText(state: CoreState, requestId: string): boolean {
  if (!KNOWN_FAULTS.has("earlier-text-ends-answer")) return false;
  if (state.repliesTo(requestId).length < 2) return false;
  const earlier = new Set(
    state
      .outputsOf(requestId)
      .slice(0, -1)
      .map(({ text }) => text),
  );
  return state.chat.answers.some(
    (answer) => answer.requestId === requestId && answer.complete && earlier.has(answer.text),
  );
}

/** Whether two readers of the output have each posted the answer. */
export function isDoubled({ chat }: CoreState, requestId: string): boolean {
  if (!KNOWN_FAULTS.has("late-event-doubles-answer")) return false;
  const texts = chat.answers
    .filter((answer) => answer.requestId === requestId && answer.complete && answer.text !== "")
    .map(({ text }) => text);
  return new Set(texts).size < texts.length;
}

/** Whether an ended life of Core has left the file in a message that no later one knows of. */
export function isInUnknownMessage({ chat }: CoreState, channel: string, file: string): boolean {
  if (!KNOWN_FAULTS.has("message-of-ended-core-stays")) return false;
  return chat
    .answersIn(channel)
    .filter(({ id, requestId }) => requestId === undefined && !chat.rest.writers.get(id)?.alive)
    .some(({ id }) =>
      chat.server.get(id)!.payload.attachments.some(({ filename }) => filename === file),
    );
}

/** Whether a later life of Core has gone on with an answer from its first word, and has added the file to it once more. */
export function isAttachedAgain(state: CoreState, channel: string, file: string): boolean {
  const { chat, requests } = state;
  if (!KNOWN_FAULTS.has("late-event-doubles-answer")) return false;
  const answers = chat.answersIn(channel);
  return [...requests.values()].some(({ requestId, writer }) => {
    const parts = answers.filter((answer) => answer.requestId === requestId);
    const writers = [writer, ...parts.map(({ id }) => chat.rest.writers.get(id))];
    if (writers.every((other) => !other || other.alive)) return false;
    const attached = parts
      .flatMap(({ id }) => chat.server.get(id)!.payload.attachments)
      .filter(({ filename }) => filename === file);
    return attached.length > Math.max(1, state.sentCount(requestId, file));
  });
}

/** Whether a delayed edit has put an older text in the place of an answer to the request. */
export function isOutdated({ chat }: CoreState, requestId: string): boolean {
  if (!KNOWN_FAULTS.has("late-edit-replaces-answer")) return false;
  return chat.answers.some(
    (answer) => answer.requestId === requestId && chat.rest.outdated.has(answer.id),
  );
}

function showsTheEndOf(answer: string, preview: string): boolean {
  return CUT.test(preview) && answer.trimEnd().endsWith(preview.replace(CUT, "").trimEnd());
}

/** Whether the chat has the whole answer in a message that a steer has ended, and an empty one or nothing after it. */
export function endsEmpty(state: CoreState, requestId: string): boolean {
  if (!KNOWN_FAULTS.has("steered-answer-ends-empty")) return false;
  const own = state.chat.answers.filter((answer) => answer.requestId === requestId);
  const output = state.outputsOf(requestId).at(-1);
  const last = own.at(-1);
  // An agent that decides not to answer says nothing at all.
  if (!last || !output?.text) return false;
  const isEnded = !last.complete && last.cancels === undefined;
  if (last.text !== "" && !isEnded) return false;
  // What stays of a long answer is a preview, which shows the end only.
  const isCut = KNOWN_FAULTS.has("moved-answer-loses-its-start");
  if (isCut && own.some(({ text }) => showsTheEndOf(output.text, text))) return true;
  return output.text.split("\n\n").every((part) => own.some(({ text }) => text.includes(part)));
}

/** Whether a run has the message only in a conversation that Core has shortened. */
export function isCutOffMessage(state: CoreState, requestId: string): boolean {
  if (!KNOWN_FAULTS.has("joined-message-is-cut-off")) return false;
  return state.model.calls.some(
    ({ deliveryId, isShortened }) =>
      isShortened && state.requests.get(deliveryId)?.requestId === requestId,
  );
}

/** Whether a request has taken over the message, but only in a conversation that Core has shortened. */
export function isTakenButCutOff(state: CoreState, name: string): boolean {
  if (state.readBy(name).length > 0) return false;
  return [...state.requests.values()].some(
    ({ requestId, inputs, names }) =>
      names.has(name) && !inputs.includes(name) && isCutOffMessage(state, requestId),
  );
}

/** Whether a piece of the answer came into the output of the request after the text that replaces it. */
export function hasLateText(state: CoreState, requestId: string): boolean {
  if (!KNOWN_FAULTS.has("late-text-is-appended")) return false;
  let resetAt = 0;
  return state.outputEvents(requestId).some(({ fields }) => {
    const publishedAt = Number(fields.ts);
    if (fields.type === "evt.agent.output.text.reset") resetAt = publishedAt;
    return fields.type === "evt.agent.output.delta.text" && publishedAt < resetAt;
  });
}

/** Whether a cancel of another message, which was in the conversation of this request, has ended it. */
export function isCancelledByMistake(state: CoreState, request: Request): boolean {
  if (!KNOWN_FAULTS.has("cancel-hits-another-request")) return false;
  return [...state.cancelled.keys(), ...state.cancelledEarly].some(
    (requestId) => requestId !== request.requestId && requestId.includes(`:${request.channel}:`),
  );
}

/** Whether a cancel of the request has found nothing to end, or only a part of it. */
export function isHalfCancelled(state: CoreState, requestId: string): boolean {
  const channel = [...state.requests.values()].find(
    (other) => other.requestId === requestId,
  )?.channel;
  const hasHitAnother = [...state.requests.values()].some(
    (other) =>
      other.channel === channel &&
      other.outcome?.kind === "cancelled" &&
      state.cancelled.get(other.requestId)?.deliveryId === undefined &&
      isCancelledByMistake(state, other),
  );
  if (hasHitAnother) return true;
  if (!KNOWN_FAULTS.has("cancel-misses-what-waits")) return false;
  const known = [...state.requests.values()].filter((request) => request.requestId === requestId);
  const isDisturbed = known.some(({ recordedAt }) => state.simulation.disturbedUntil >= recordedAt);
  return known.some(
    ({ outcome }) =>
      outcome?.kind === "cancelled" || (outcome?.code === "control-target-absent" && isDisturbed),
  );
}

/** Whether a cancel came for the request before there was one. */
export function isCancelledEarly({ cancelledEarly }: CoreState, requestId: string): boolean {
  return KNOWN_FAULTS.has("cancel-misses-waiting-message") && cancelledEarly.has(requestId);
}

/** Whether Core has worked on another message of the request when the cancel came, and ended that one. */
export function outlivesCancel({ requests }: CoreState, deliveryId: string): boolean {
  if (!KNOWN_FAULTS.has("cancel-misses-what-waits")) return false;
  const requestId = requests.get(deliveryId)?.requestId;
  return [...requests.values()].some(
    ({ id, inputs, outcome, ...other }) =>
      other.requestId === requestId &&
      id !== deliveryId &&
      inputs.length > 0 &&
      outcome?.kind === "completed" &&
      !outcome.code,
  );
}

/** Until when the runner could not take this cancel, because it waited for the files of messages that join a run. */
export function heldBackUntil({ chat, requests }: CoreState, { core, at }: Cancel): number {
  if (!KNOWN_FAULTS.has("slow-file-holds-up-cancels")) return at;
  const joined = new Set(
    [...requests.values()].flatMap(({ queue, inputs }) => (queue === "prompt" ? [] : inputs)),
  );
  return chat.cdn.downloads
    .filter(({ generation, message }) => generation === core && joined.has(message))
    .reduce(
      (until, { beganAt, endedAt = Number.POSITIVE_INFINITY }) =>
        beganAt <= until ? Math.max(until, endedAt) : until,
      at,
    );
}

/** Whether Core finds the run by this message. It knows only what the first prompt of the run has, and what waits. */
export function canCancelAt(state: CoreState, name: string, requestId: string): boolean {
  if (!KNOWN_FAULTS.has("menu-cancel-misses-its-run")) return true;
  // A message that joins a run at work waits in its agent, where a cancel does not look.
  const isAtWork = state.model.calls.some(
    ({ deliveryId, generation }) =>
      generation === state.core && state.requests.get(deliveryId)?.requestId === requestId,
  );
  const isInTheQueue = !isAtWork && state.readBy(name).length === 0;
  return [...state.requests.values()].some(
    (request) =>
      request.requestId === requestId &&
      request.names.has(name) &&
      (request.queue === "prompt" || isInTheQueue),
  );
}

/** Whether the run could not say that its reply begins, so that nothing shows how it ended. */
export function isUnannounced(state: CoreState, { id, requestId, outcome, writer }: Request) {
  if (!KNOWN_FAULTS.has("failed-run-is-not-announced") || outcome?.kind !== "failed") return false;
  const { answers, rest } = state.chat;
  const isShown = answers.some(
    (answer) => answer.requestId === requestId && rest.writers.get(answer.id) === writer,
  );
  if (isShown) return false;
  return state
    .outputsOf(requestId)
    .some((output) => output.id === id && output.text === "Error: Event publish failed");
}

/** Whether a message that joined the request has started its agent before the run did. */
export function isStartedByJoining(state: CoreState, { requestId }: Request): boolean {
  if (!KNOWN_FAULTS.has("joining-message-starts-the-run")) return false;
  return state
    .outputsOf(requestId)
    .some(({ text }) => text.includes("Agent is already processing"));
}

/** Whether the run began with a message that joined it, and has never read this one of its own. */
export function beganWithoutIt(state: RunState, { id, requestId }: RunRequest, name: string) {
  if (!KNOWN_FAULTS.has("joining-message-starts-the-run")) return false;
  const joined = [...state.requests.values()]
    .filter((other) => other.requestId === requestId && other.id !== id)
    .flatMap(({ inputs }) => inputs);
  return state.model.calls.some(
    ({ deliveryId, inputs }) =>
      deliveryId === id && !inputs.includes(name) && inputs.some((input) => joined.includes(input)),
  );
}

/**
 * Whether the agent began with a message that joined after this one, which still waited for its file. The stored progress
 * of the run says that it has this one, so the next life of Core does not bring it again.
 */
export function isPassedByJoining(state: CoreState, request: Request, name: string): boolean {
  if (!KNOWN_FAULTS.has("joining-message-starts-the-run")) return false;
  const { id, requestId, recordedAt, outcome } = request;
  if (outcome?.code !== "active-control-projection-recovered") return false;
  const later = [...state.requests.values()]
    .filter((other) => other.requestId === requestId && other.id !== id)
    .filter((other) => other.recordedAt >= recordedAt)
    .flatMap(({ inputs }) => inputs);
  return state.model.calls.some(
    ({ deliveryId, inputs }) =>
      state.requests.get(deliveryId)?.requestId === requestId &&
      !inputs.includes(name) &&
      inputs.some((input) => later.includes(input)),
  );
}

/** Whether Discord has not taken the last text of a part of the answer, before the rest of it moved below a message. */
export function losesItsLastEdit({ chat }: CoreState, requestId: string): boolean {
  if (!KNOWN_FAULTS.has("moved-answer-keeps-its-button")) return false;
  const parts = chat.answers.filter((answer) => answer.requestId === requestId);
  return parts.slice(0, -1).some(({ id }) => chat.rest.unchanged.has(id));
}

/** Whether the final messages of an answer begin where a preview above them ends. */
export function losesItsStart(state: CoreState, requestId: string): boolean {
  if (!KNOWN_FAULTS.has("moved-answer-loses-its-start")) return false;
  const parts = state.chat.answers.filter((answer) => answer.requestId === requestId);
  const outputs = state.outputsOf(requestId).map(({ text }) => text);
  return parts.some(({ text: preview }, index) => {
    const shown = preview.replace(CUT, "").trimEnd();
    if (shown === "") return false;
    // A last text that replaces what the preview had, such as an error, loses as much of its own.
    const rests = outputs.map((output) =>
      output.slice(Math.max(output.indexOf(shown), 0) + shown.length).trimStart(),
    );
    // The answer can move more than once.
    return parts
      .slice(index + 1)
      .some(
        ({ text }) => text.trim() !== "" && rests.some((rest) => rest.startsWith(text.trimStart())),
      );
  });
}

/** Whether a message joined the request when it had ended. */
export function ranAgain(state: CoreState, { requestId }: Request): boolean {
  if (!KNOWN_FAULTS.has("ended-request-runs-again")) return false;
  const runs = [...state.requests.values()].filter(
    (other) =>
      other.requestId === requestId &&
      other.inputs.length > 0 &&
      other.outcome &&
      other.outcome.code !== "active-input-applied",
  );
  return runs.length > 1;
}

/** Whether the request had ended when this message joined it, which then has no conversation of its own. */
export function joinedAnEndedOne(state: CoreState, deliveryId: string): boolean {
  const request = state.requests.get(deliveryId);
  if (!request || !KNOWN_FAULTS.has("ended-request-runs-again")) return false;
  return [...state.requests.values()].some(
    ({ id, requestId, inputs, endedAt }) =>
      id !== deliveryId &&
      requestId === request.requestId &&
      inputs.length > 0 &&
      endedAt !== undefined &&
      endedAt <= request.recordedAt,
  );
}

/** Whether the message came too late to join the request of the other one, and Core has put that into its prompt. */
export function beginsWithAnEndedOne(
  { requests }: CoreState,
  name: string,
  other: string,
): boolean {
  if (!KNOWN_FAULTS.has("ended-request-crosses-the-divider")) return false;
  const targets = [...requests.values()]
    .filter(({ inputs, outcome }) => inputs.includes(name) && outcome?.code === "target-ended")
    .map(({ requestId }) => requestId);
  return [...requests.values()].some(
    ({ requestId, inputs, names }) =>
      targets.includes(requestId) && (inputs.includes(other) || names.has(other)),
  );
}

/**
 * Whether the message of this prompt came too late to join a request that was compacted, whose conversation has the
 * message or the tool result.
 */
export function comesWithAnEndedOne(
  { requests, model }: CoreState,
  item: string,
  { deliveryId }: ModelCall,
): boolean {
  if (!KNOWN_FAULTS.has("ended-request-brings-its-history")) return false;
  const own = requests.get(deliveryId);
  const targets = [...requests.values()]
    .filter(({ outcome }) => outcome?.code === "target-ended")
    .filter(({ inputs }) => inputs.some((name) => own?.inputs.includes(name)))
    .map(({ requestId }) => requestId);
  return model.calls.some(
    (call) =>
      (call.isCompacted || call.isCut) &&
      targets.includes(requests.get(call.deliveryId)?.requestId ?? "") &&
      (call.inputs.includes(item) || call.results.includes(item)),
  );
}

/** Whether a job has woken the session before, with a run that said nothing. */
export function followsASilentWake(state: CoreState, deliveryId: string): boolean {
  if (!KNOWN_FAULTS.has("woken-run-repeats-the-history")) return false;
  const own = state.requests.get(deliveryId);
  return [...state.requests.values()].some(
    ({ id, requestId, channel, outcome }) =>
      requestId.includes(":wake:") &&
      channel === own?.channel &&
      outcome?.kind === "completed" &&
      !outcome.code &&
      // An attempt that failed can have told of its error first.
      (state.outputsOf(requestId).findLast((output) => output.id === id)?.text ?? "") === "",
  );
}

/** Whether the history of the channel has the same decision not to answer twice. */
export function repeatsAWait(state: CoreState, { requestId, channel }: Request): boolean {
  if (!KNOWN_FAULTS.has("interrupted-wait-is-repeated")) return false;
  const isRefused = state
    .outputsOf(requestId)
    .some(({ text }) => text.includes("Canonical history repeats a tool call"));
  if (!isRefused) return false;
  return [...state.requests.values()].some(
    (earlier) =>
      earlier.channel === channel &&
      (state.waiting.has(earlier.requestId) ||
        earlier.inputs.some((name) => state.unanswered.has(name))),
  );
}

/** Whether another life of Core has finished the request than the one that got this result. */
export function isEarlyWork(state: CoreState, last: ModelCall, result: string): boolean {
  if (!KNOWN_FAULTS.has("early-work-is-not-stored")) return false;
  const first = state.model.calls.find(({ results }) => results.includes(result));
  if (!first) return false;
  if (first.generation !== last.generation) return true;
  // A Core that finds the answer of a compacted run finished stores only what came after the compaction.
  const writer = state.requests.get(last.deliveryId)?.writer;
  return last.isCompacted && writer !== undefined && writer !== last.generation;
}

/** Whether a request has ended with one run, and another message that waited to join it now has a run of its own. */
export function isLaterRun(state: CoreState, deliveryId: string, earlier: string): boolean {
  if (!KNOWN_FAULTS.has("ended-request-runs-again") || deliveryId === earlier) return false;
  const first = state.requests.get(earlier);
  return (
    first?.endedAt !== undefined && first.requestId === state.requests.get(deliveryId)?.requestId
  );
}

/** Whether a starting Core has thrown away the stored progress of the run. It may do that with a damaged database. */
export function lostItsJournal(state: RunState, deliveryId: string): boolean {
  const isReset = state.logs.some(
    ({ generation, message }) =>
      generation.failedStatements.length > 0 &&
      /^Agent run journal (?:recovery reset|disabled|startup progress discarded)/u.test(message),
  );
  if (isReset || state.core?.failedStatements.includes(PREPARES_JOURNAL)) return true;
  if (!KNOWN_FAULTS.has("progress-is-discarded-at-startup")) return false;
  return state.logs.some(
    ({ message, context }) =>
      message === "Agent run journal startup progress discarded" &&
      context.requestDeliveryId === deliveryId &&
      DISCARDS.has(String(context.reason)),
  );
}

/** Whether another run than the one that waited for the subagent has taken over, without its progress. */
export function forgetsAwaited(
  state: CoreState,
  order: { readonly deliveryId: string; readonly generation: Generation } | undefined,
): boolean {
  if (!KNOWN_FAULTS.has("result-of-awaited-subagent-is-forgotten")) return false;
  if (!order || order.generation === state.live?.generation) return false;
  const isJoined =
    state.requests.get(order.deliveryId)?.outcome?.code === "coalesced-into-active-run";
  return isJoined || lostItsJournal(state, order.deliveryId);
}

/** A run has failed, or could not publish an event. A subagent can fail for that reason at the same moment. */
const GIVEN_UP = /^(?:parent run failed: |Event publish failed|Connection is closed)/u;

/** For how long a starting Core waits for the requests that it means to go on with. */
const KEEPS_FOR_MS = 120_000;

function hasLostItsJournal(state: CoreState, parent: string): boolean {
  return [...state.requests.values()].some(
    ({ id, requestId }) => requestId === parent && lostItsJournal(state, id),
  );
}

/** Whether the parent has heard of the subagent in a run whose stored progress a starting Core has thrown away. */
export function hasForgottenReport(
  state: CoreState,
  { parent, delivery }: { readonly parent: string; readonly delivery: string | null },
): boolean {
  return delivery === "delivered" && hasLostItsJournal(state, parent);
}

/** Whether a starting Core has given up the subagent or its result, although its parent goes on. */
export function isTakenForOrphan(
  state: CoreState,
  run: {
    readonly parent: string;
    readonly detail: string | null;
    readonly delivery: string | null;
  },
  end: { readonly at: number; readonly by: Generation } | undefined,
): boolean {
  if (run.delivery !== "orphaned" && !run.detail?.startsWith("Orphaned subagent:")) return false;
  const isLate = end !== undefined && end.at - end.by.startedAt >= KEEPS_FOR_MS;
  if (isLate && KNOWN_FAULTS.has("subagents-of-late-parent-are-cancelled")) return true;
  if (!KNOWN_FAULTS.has("subagents-of-repeated-run-are-cancelled")) return false;
  return hasLostItsJournal(state, run.parent) || couldNotStoreIt(state, run.parent);
}

/** Whether a stopping Core has broken off the tool call that waited for the subagent. */
export function isCancelledByAStop(
  { stopping }: CoreState,
  run: { readonly isSync: boolean; readonly detail: string | null },
  end: { readonly at: number; readonly by: Generation } | undefined,
): boolean {
  if (!KNOWN_FAULTS.has("awaited-subagent-is-cancelled-by-a-stop") || !end) return false;
  const stop = stopping.get(end.by);
  return (
    run.isSync && run.detail === "parent request aborted" && stop !== undefined && end.at > stop.at
  );
}

/** Whether the database refused something in a life of Core that ran the request, so its progress can be missing. */
function couldNotStoreIt({ model, requests }: CoreState, parent: string): boolean {
  return model.calls.some(
    ({ deliveryId, generation }) =>
      requests.get(deliveryId)?.requestId === parent &&
      generation.failedStatements.some((label) => label.startsWith("request-delivery.db")),
  );
}

/** Whether the parent has failed and cancelled its subagents, although the next life of Core goes on with it. */
export function isGivenUpByParent(
  run: { readonly parent: string; readonly delivery: string | null },
  all: readonly { readonly parent: string; readonly detail: string | null }[],
): boolean {
  if (!KNOWN_FAULTS.has("subagents-of-failed-parent-are-given-up")) return false;
  if (run.delivery !== "delivered") return false;
  return all.some(({ parent, detail }) => parent === run.parent && GIVEN_UP.test(detail ?? ""));
}

/** Whether Core has asked the agent of the request to go on from its own answer. */
export function goesOnFromItsAnswer(state: CoreState, requestId: string | undefined): boolean {
  if (!KNOWN_FAULTS.has("read-report-fails-an-answered-run") || !requestId) return false;
  return state
    .outputsOf(requestId)
    .some(({ text }) => text.includes("Cannot continue from assistant message"));
}

/** Whether a stopping Core has broken off a tool of the request, and then asked the model without its result. */
export function goesOnInAStop(state: CoreState, requestId: string | undefined): boolean {
  if (!KNOWN_FAULTS.has("broken-off-run-fails-in-a-stop") || !requestId) return false;
  const { simulation, stopping } = state;
  const startOfTime = simulation.wallNow - simulation.now;
  return state.outputsOf(requestId).some(({ text, at }) => {
    if (!LACKS_A_RESULT.test(text)) return false;
    const failedAt = at - startOfTime;
    return [...stopping.values()].some(
      (stop) => failedAt >= stop.at && failedAt <= stop.at + FORCED_EXIT_AFTER_MS,
    );
  });
}

/** Whether a report that is read now is lost with the conversation, which a stopping Core does not store any more. */
export function forgetsWhatIsRead({ stopping }: CoreState, life: Generation): boolean {
  return KNOWN_FAULTS.has("read-report-is-forgotten") && stopping.has(life);
}

/** Whether Core has crashed after it had noted a report as read, and before a prompt of this agent could have it. */
export function crashesBeforeReading(
  { stopping }: CoreState,
  own: readonly SubagentPrompt[],
  noted: { readonly at: number; readonly by: Generation } | undefined,
): boolean {
  if (!KNOWN_FAULTS.has("read-report-is-forgotten") || !noted || noted.by.alive) return false;
  if (stopping.has(noted.by)) return false;
  return !own.some(({ call }) => call.generation === noted.by && call.startedAt > noted.at);
}

/** Whether a report is lost because Core has crashed before it had stored the conversation of one of these prompts. */
export function crashesAfterReading(
  { live }: CoreState,
  own: readonly SubagentPrompt[],
  runId: string,
): boolean {
  if (!KNOWN_FAULTS.has("read-report-is-forgotten")) return false;
  const reading = own.findLast(({ reports }) => reports.some((report) => report.runId === runId));
  if (!reading || reading.call.generation === live?.generation) return false;
  return own.findLast(({ call }) => call.generation === reading.call.generation) === reading;
}

/**
 * Whether the last of these calls has read a report just before a crash. The request then ends with the answer that the
 * agent had given before that.
 */
export function losesItsLastAnswer(
  { parameters }: CoreState,
  calls: readonly ModelCall[],
): boolean {
  if (!KNOWN_FAULTS.has("read-report-is-forgotten") || parameters.extra !== "subagents")
    return false;
  const last = calls.at(-1);
  if (!last || last.generation.alive) return false;
  return calls.length > 1 && /\bafter (?:(?:child|note)-\d|a \w+ run\b)/u.test(last.answer ?? "");
}

/** Whether a run that could not publish its failure can have given up a report in this life of Core. */
export function givesUpUnread({ stopping }: CoreState, life: Generation): boolean {
  if (!KNOWN_FAULTS.has("subagents-of-failed-parent-are-given-up")) return false;
  return stopping.get(life)?.isOrderly === false;
}

/** Whether a run has failed because somebody has changed the model of its agents. */
export function hasOtherModel(
  { settings }: CoreState,
  { detail }: { readonly detail: string | null },
): boolean {
  if (!KNOWN_FAULTS.has("changed-model-fails-a-repeated-agent")) return false;
  const models = new Set(settings?.history.map((entry) => entry.settings.model));
  return models.size > 1 && detail === "Workflow dispatch authorization was rejected";
}

/** Whether the end of a subagent can have woken an agent that did not notice its own stop at `since`. */
export function isWokenAfterItsStop(
  requestId: string | undefined,
  since: number,
  all: readonly { readonly id: string; readonly parent: string; readonly isSync: boolean }[],
  ends: ReadonlyMap<string, { readonly at: number }>,
): boolean {
  if (!KNOWN_FAULTS.has("waiting-agent-misses-its-stop")) return false;
  return all.some(({ id, parent, isSync }) => {
    const end = ends.get(id);
    return parent === requestId && !isSync && end !== undefined && end.at > since;
  });
}

/** Whether a note has a run of its own, although a restarted run of the same subagent has got it too. */
export function isGivenTwice(
  { requests }: CoreState,
  note: string,
  session: string | undefined,
  all: readonly { readonly name: string; readonly session: string }[],
): boolean {
  if (!KNOWN_FAULTS.has("missed-note-is-given-twice")) return false;
  const runs = all.filter((row) => row.name === note && row.session === session);
  if (runs.length !== 1) return runs.length > 1;
  return [...requests.values()].some(
    ({ channel, outcome }) =>
      channel === session && outcome?.code === "active-control-projection-recovered",
  );
}

/** Whether these are the runs of one note, each of which another life of Core has made. */
export function areRunsOfOneNote(
  runs: readonly { readonly name: string; readonly by: Generation | undefined }[],
): boolean {
  if (!KNOWN_FAULTS.has("missed-note-is-given-twice")) return false;
  const [{ name } = { name: "" }] = runs;
  if (!name.startsWith("note-") || runs.some((run) => run.name !== name)) return false;
  return new Set(runs.map(({ by }) => by)).size === runs.length;
}

/** By the outcome of a message that Core drops, the fault that it shows. */
const DROPS: ReadonlyMap<string | undefined, string> = new Map([
  ["active-request-mismatch", "note-to-ending-subagent-is-dropped"],
  ["active-run-required", "note-to-ending-subagent-is-dropped"],
  ["follow-up-failed", "note-is-dropped-at-the-limit"],
]);

/** Whether a message to a subagent came when that had given its answer, or could not start another run. */
export function hasDroppedNote(state: CoreState, requestId: string | undefined): boolean {
  return [...state.requests.values()].some(
    ({ requestId: target, queue, outcome }) =>
      target === requestId &&
      queue !== "prompt" &&
      outcome?.kind === "abandoned" &&
      KNOWN_FAULTS.has(DROPS.get(outcome.code) ?? ""),
  );
}

/** Whether Core can have given up the result of the subagent as that of an orphan because Redis was away. */
export function hasUnregisteredParent(
  { parameters }: CoreState,
  { delivery }: { readonly delivery: string | null },
): boolean {
  if (!KNOWN_FAULTS.has("subagents-of-unregistered-parent-are-cancelled")) return false;
  return parameters.redis === "outages" && delivery === "orphaned";
}

/** Whether the agent of a workflow run has got its prompt in two deliveries. */
export function hasTwoPrompts(state: CoreState, requestId: string | undefined): boolean {
  if (!KNOWN_FAULTS.has("prompt-joins-its-own-run")) return false;
  if (!requestId?.startsWith("wfr:")) return false;
  const deliveries = [...state.requests.values()].filter(
    (request) => request.requestId === requestId && request.queue === "prompt",
  );
  return deliveries.length > 1;
}

/** Whether an earlier life of Core had the answer of this run, but no progress of it that this one could go on from. */
export function continuesItself(
  { model, records, simulation }: CoreState,
  { deliveryId, generation }: ModelCall,
): boolean {
  if (!KNOWN_FAULTS.has("repeated-subagent-continues-itself")) return false;
  const hasAnswered = model.calls.some(
    (earlier) =>
      earlier.deliveryId === deliveryId &&
      earlier.generation !== generation &&
      earlier.complete &&
      earlier.answer !== undefined,
  );
  if (!hasAnswered) return false;
  const progress = records.read(
    `SELECT 1 FROM agent_run_wal_events
     WHERE request_delivery_id = ? AND event_kind = 'checkpoint' AND created_at < ?`,
    deliveryId,
    simulation.wallNow - (simulation.now - generation.startedAt),
  );
  return progress.length === 0;
}

/** Whether the engine waits for an agent that has ended, because it refuses what came of the first of two prompts. */
export function waitsForEndedAgent(
  state: CoreState,
  run: { readonly state: string; readonly request: string | undefined },
): boolean {
  if (run.state !== "running" || !hasTwoPrompts(state, run.request)) return false;
  return [...state.requests.values()].every(
    ({ requestId, outcome }) => requestId !== run.request || outcome,
  );
}

/** Whether the request was cancelled before anything was stored of its channel. */
export function hasNoHistory(state: JobState, deliveryId: string | null): boolean {
  if (!KNOWN_FAULTS.has("job-of-cancelled-run-wakes-nobody")) return false;
  const request = state.requests.get(deliveryId ?? "");
  return request?.outcome?.kind === "cancelled" && !state.hasTranscript(request.channel);
}

/** Whether the request had a question that was cancelled between two of its answers. */
export function failedWithItsQuestion(state: CoreState, request: Request): boolean {
  if (!KNOWN_FAULTS.has("late-answer-fails-request")) return false;
  if (state.parameters.extra !== "questions") return false;
  const cancelled = state.records.read(
    `SELECT 1 FROM agent_question_calls
     WHERE request_delivery_id = ? AND mode = 'deferred' AND state = 'cancelled' AND answers_json <> '[]'`,
    request.id,
  );
  return cancelled.length > 0;
}

/** Whether Core has missed its only chance to take the buttons off the card of a question that it has ended. */
export function isLeftAlone(
  { chat }: CoreState,
  message: string,
  endedBy: Generation | undefined,
): boolean {
  if (!KNOWN_FAULTS.has("ended-question-keeps-buttons") || !endedBy) return false;
  if (chat.rest.unchanged.has(message)) return true;
  return !endedBy.alive || !chat.server.get(message)!.isKnown;
}

/** Whether the runner never hears of what this agent is to do, because it subscribed after it. */
export function isUnheardAgent(
  { early, requests }: CoreState,
  requestId: string | undefined,
): boolean {
  return (
    requestId !== undefined && [...early].some((id) => requests.get(id)?.requestId === requestId)
  );
}

/** Whether the runner never hears of a request of the workflow run, because it subscribed after it. */
export function isNeverRead({ early, requests }: CoreState): boolean {
  return [...early].some((id) => requests.get(id)?.channel.startsWith("workflow:"));
}

/** Whether the chat has a card of a workflow run that Core does not know of. */
export function isLostCard({ chat, workflows }: CoreState, message: string): boolean {
  if (!KNOWN_FAULTS.has("card-is-sent-twice")) return false;
  const { id, isKnown } = chat.server.get(message)!;
  if (!isKnown) return true;
  const writer = chat.rest.writers.get(message);
  if (writer?.alive && writer.failedStatements.length === 0) return false;
  const [card] = workflows.read<{ readonly ref: string | null }>(
    `SELECT message_ref_json AS ref FROM workflow_surface_bindings`,
  );
  return !card?.ref?.includes(id);
}

/** Whether a delayed edit has put an older state in the place of what the card of a workflow run said. */
export function isOutdatedCard({ chat }: CoreState, message: string): boolean {
  return KNOWN_FAULTS.has("late-edit-replaces-card") && chat.rest.outdated.has(message);
}

/** Whether nobody can go on with a paused run, because its card has the dead buttons of an older state. */
export function isLockedByItsCard(state: CoreState): boolean {
  return state.chat.answers.some(
    ({ id, offers }) => offers.length > 0 && isOutdatedCard(state, id),
  );
}

/** Whether Core believes that it has shown the end of the run on its card, though it ended before it did. */
export function isOverlookedCard({ simulation, workflows, live }: CoreState): boolean {
  const [card] = workflows.read<{ readonly changedAt: number; readonly endedAt: number }>(
    `SELECT card.updated_at AS changedAt, run.terminal_at AS endedAt
     FROM workflow_runs AS run JOIN workflow_surface_bindings AS card ON card.run_id = run.run_id
     WHERE card.updated_at >= run.terminal_at`,
  );
  if (!card) return false;
  if (card.changedAt === card.endedAt) return KNOWN_FAULTS.has("card-changed-at-the-end-is-stale");
  const startedAt = live?.generation.startedAt ?? simulation.now;
  const isOfEarlierLife = simulation.wallNow - card.changedAt > simulation.now - startedAt;
  return isOfEarlierLife && KNOWN_FAULTS.has("checked-card-seems-current");
}

/** Whether a button had been replaced before Core looked at its press. */
export function isRefusedPress({ simulation, workflows }: CoreState, press: string): boolean {
  if (!KNOWN_FAULTS.has("press-of-old-button-is-refused")) return false;
  const token = press.slice(press.lastIndexOf(":") + 1);
  const expired = workflows.read(
    `SELECT 1 FROM workflow_surface_actions
     WHERE token_sha256 = ? AND consumed_at IS NULL AND expected_message_ref_json IS NOT NULL AND expires_at <= ?`,
    new Bun.CryptoHasher("sha256").update(token).digest("hex"),
    simulation.wallNow,
  );
  return expired.length > 0;
}

/** Whether the workflow engine has refused the result of an agent, and waits for another. */
function hasLostAResult(state: CoreState, run: string): boolean {
  if (!KNOWN_FAULTS.has("resumed-run-loses-its-result")) return false;
  const lost = state.workflows
    .read<{ readonly requestId: string }>(
      `SELECT request_id AS requestId FROM workflow_request_dispatches AS dispatch
       WHERE run_id = ? AND (owner_id IS NULL OR (active = 0 AND prompt_published_at IS NULL)) AND NOT EXISTS (
         SELECT 1 FROM workflow_request_terminal_receipts AS receipt
         WHERE receipt.request_id = dispatch.request_id
       )`,
      run,
    )
    .map(({ requestId }) => state.chat.named(requestId));
  return [...state.requests.values()].some(
    ({ requestId, outcome }) => outcome?.kind === "failed" && lost.includes(requestId),
  );
}

/**
 * Whether the databases, Redis or the blob storage have refused something. The workflow engine then ends its run as
 * failed. For the blob storage, see `failed-blob-request-ends-run` of the scenario `workflow`.
 */
export function hasLostItsStorage({ simulation, redis, blobs }: CoreState): boolean {
  return simulation.databaseErrors.size > 0 || redis.refusals > 0 || (blobs?.failures ?? 0) > 0;
}

/** Whether the run waits in vain for the end of an agent that has ended. */
export function waitsInVain(state: CoreState, run: string): boolean {
  if (hasLostAResult(state, run)) return true;
  return state.workflows
    .read<{ readonly requestId: string }>(
      `SELECT request_id AS requestId FROM workflow_operations
       WHERE run_id = ? AND kind = 'agent' AND state IN ('dispatched', 'running') AND request_id IS NOT NULL`,
      run,
    )
    .map(({ requestId }) => state.chat.named(requestId))
    .some(
      (request) =>
        isUnheardAgent(state, request) || waitsForEndedAgent(state, { state: "running", request }),
    );
}

/** Whether an agent of the workflow run has said the same twice, because it went on with its prompt. */
export function isSaidTwice(state: CoreState, result: string, expected: string): boolean {
  const ofRun = [...state.requests.values()].filter(({ requestId }) =>
    requestId.startsWith("wfr:"),
  );
  // A crash cut off its answer. Core keeps what it had published, and this model says all of it again.
  const isRepeated = ofRun.some(
    ({ id }) =>
      state.model.calls.filter((call) => call.deliveryId === id && call.answer).length > 1,
  );
  if (result === "" || !isRepeated) return false;
  const once = JSON.stringify(JSON.parse(result), (_, value: unknown) => {
    if (typeof value !== "string") return value;
    const last = value.split("\n\n").at(-1)!;
    return value.split("\n\n").every((begun) => last.startsWith(begun)) ? last : value;
  });
  return once === expected;
}

/** Whether the message replies to an answer that the router waits for, although it has ended. */
export function isHeldBack({ chat, startedLate }: CoreState, { replyTo }: Message): boolean {
  if (!replyTo || !KNOWN_FAULTS.has("late-start-holds-replies")) return false;
  const answer = chat.answers.find(({ id }) => id === replyTo);
  return answer?.requestId !== undefined && startedLate.has(answer.requestId);
}

/** Whether the message had a file, and has joined a run or began one that others joined. */
export function hasJoinedWithFile({ chat, requests }: CoreState, name: string): boolean {
  if (!KNOWN_FAULTS.has("joined-file-is-repeated")) return false;
  const message = chat.server.get(name.slice(name.indexOf("/") + 1));
  return (
    message !== undefined &&
    message.payload.attachments.length > 0 &&
    [...requests.values()].some(
      ({ inputs, requestId }) =>
        inputs.includes(name) &&
        [...requests.values()].some(
          (other) => other.requestId === requestId && other.queue !== "prompt",
        ),
    )
  );
}

/**
 * Whether an earlier life of Core has made a request with one of the messages, or one of the two requests is for all
 * that the channel had last.
 */
export function isRoutedAgain(
  { requests, isActive }: CoreState,
  earlier: Request,
  names: readonly string[],
): boolean {
  if (!KNOWN_FAULTS.has("answered-message-is-routed-again") || !isActive) return false;
  if (earlier.inputs.length > 1 || names.length > 1) return true;
  return [...requests.values()].some(
    ({ inputs, recorder }) => !recorder?.alive && inputs.some((name) => names.includes(name)),
  );
}

/** Whether the request is for all that the channel had last, with this message of a workflow among it. */
export function isRoutedWithOthers(
  { isActive }: CoreState,
  { inputs, queue }: Request,
  name: string,
): boolean {
  if (!KNOWN_FAULTS.has("answered-message-is-routed-again") || !isActive) return false;
  return queue === "prompt" && inputs.length > 1 && inputs.at(-1) !== name;
}

/** Whether so many messages came after this one that the prompt of its request could not have it. */
export function isCrowdedOut(state: CoreState, message: Message): boolean {
  if (!KNOWN_FAULTS.has("long-batch-loses-its-start") || !state.isActive) return false;
  const messages = state.chat.list(message.channel);
  const later = messages.length - 1 - messages.findIndex(({ id }) => id === message.id);
  return (
    later >= PROMPT_MESSAGES &&
    [...state.requests.values()].some(
      ({ channel, queue, recordedAt }) =>
        channel === message.channel && queue === "prompt" && recordedAt >= message.writtenAt,
    )
  );
}

/** Whether the router has failed to make a request of what it had collected, and this message was in that. */
export function isInFailedBatch(state: CoreState, { channel, writtenAt }: Message): boolean {
  if (!KNOWN_FAULTS.has("failed-batch-is-dropped") || !state.isActive) return false;
  return state.logs.some(
    ({ message, at, context }) =>
      message === "router flushDebounce failed" &&
      at >= writtenAt &&
      state.chat.named(String(context.sessionId)) === channel,
  );
}

/** Whether a later message of the same batch was a reply, with whose prompt alone the router then works. */
export function isHiddenByReply(state: CoreState, message: Message): boolean {
  if (!KNOWN_FAULTS.has("reply-hides-its-batch") || !state.isActive) return false;
  return [...state.requests.values()].some(({ channel, queue, recordedAt, inputs }) => {
    const last = state.messageNamed(inputs.at(-1) ?? "");
    const isLater = last?.replyTo !== undefined && last.writtenAt >= message.writtenAt;
    return (
      isLater &&
      channel === message.channel &&
      queue === "prompt" &&
      recordedAt >= message.writtenAt
    );
  });
}

/** Whether an earlier Core accepted something for the request besides the message that its ID names. */
export function isRestrictedByRecovery(
  { requests }: CoreState,
  run: { readonly requestId: string; readonly generation: Generation },
): boolean {
  if (!KNOWN_FAULTS.has("joined-message-is-restricted-after-start")) return false;
  return [...requests.values()].some(
    ({ requestId, inputs, recorder }) =>
      requestId === run.requestId &&
      recorder !== run.generation &&
      (inputs.length === 0 ||
        inputs.some((name) => `discord:${name.replace("/", ":")}` !== requestId)),
  );
}

/** Whether a crash cut the call off. A Core that stops in order says so itself. */
export function wasCutOff({ model }: CoreState, callId: string): boolean {
  if (!KNOWN_FAULTS.has("interrupted-tool-seems-to-run")) return false;
  const asked = model.calls[Number.parseInt(callId.slice(callId.lastIndexOf("/") + 1)) - 1];
  return asked !== undefined && !asked.generation.alive;
}

/** Whether Core could not publish something of the request, which can be that a tool has ended. */
export function hasUnsentEnd({ simulation }: CoreState, requestId: string): boolean {
  if (!KNOWN_FAULTS.has("interrupted-tool-seems-to-run")) return false;
  return simulation.unsentCalls.some((call) =>
    call.includes(`publish-output(out.req.${requestId})`),
  );
}

/** Whether the agent has put its answer off, to wait for its subagents. */
export function isDroppedByWait({ waiting }: CoreState, requestId: string): boolean {
  return KNOWN_FAULTS.has("skipped-answer-drops-its-file") && waiting.has(requestId);
}

/** Whether the run has decided not to answer after it had sent the file, so that the relay threw both away. */
export function isDroppedBySilence(state: CoreState, requestId: string, file: string): boolean {
  if (!KNOWN_FAULTS.has("skipped-answer-drops-its-file")) return false;
  const events = state.outputEvents(requestId).map(({ fields }) => fields);
  const sentAt = events.findLastIndex(
    ({ type, data }) => type === "evt.agent.output.response.binary" && data!.includes(file),
  );
  return events
    .slice(sentAt + 1)
    .some(
      ({ type, data }) =>
        type === "evt.agent.output.text.reset" && data!.includes('"discardPreview":true'),
    );
}

/**
 * Whether the agent had put its answer off, to wait for subagents that a starting Core has then given up by mistake. It
 * hears of none of them, and its request ends without an answer, or with the one that it had given to an earlier message.
 */
export function waitsForOrphans(state: CoreState, requestId: string): boolean {
  if (!state.waiting.has(requestId)) return false;
  const last = state.model.calls.findLast(
    ({ deliveryId }) => state.requests.get(deliveryId)?.requestId === requestId,
  );
  const isSilent = state.outputsOf(requestId).at(-1)?.text === "" || last?.answer === undefined;
  if (!isSilent) return false;
  const isExcused =
    KNOWN_FAULTS.has("subagents-of-late-parent-are-cancelled") ||
    KNOWN_FAULTS.has("subagents-of-repeated-run-are-cancelled");
  if (!isExcused) return false;
  return state.workflows
    .read<{ readonly parent: string }>(
      `SELECT json_extract(run.completion_target_json, '$.parentRequestId') AS parent
       FROM workflow_runs AS run
       LEFT JOIN workflow_completion_deliveries AS delivery ON delivery.run_id = run.run_id
       WHERE delivery.state = 'orphaned' OR run.terminal_detail LIKE 'Orphaned subagent:%'`,
    )
    .some(({ parent }) => state.chat.named(parent) === requestId);
}

/** Whether the agent decided in the same request not to answer. */
export function isDroppedWithSkip({ requests, unanswered }: CoreState, requestId: string): boolean {
  if (!KNOWN_FAULTS.has("skipped-answer-drops-its-file")) return false;
  return [...requests.values()].some(
    (request) =>
      request.requestId === requestId && request.inputs.some((name) => unanswered.has(name)),
  );
}
