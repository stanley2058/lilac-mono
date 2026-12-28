//! `lilac-remote serve` is one session between Core and this host.
//!
//! Core keeps the session's stdin and stdout open, directly or through `ssh`, and sends every call
//! for this host over it. The session ends when stdin ends, when stdout breaks, or, with
//! `--liveness-ms`, when Core has been silent for that long. Then it ends the commands that have
//! not finished, lets a file write in progress finish, and exits.

use std::collections::HashMap;
use std::io::{self, PipeReader, Read, Write};
use std::os::fd::{BorrowedFd, IntoRawFd};
use std::process::ExitCode;
use std::sync::atomic::{AtomicI32, AtomicU64, Ordering};
use std::sync::{Arc, Condvar, Mutex, OnceLock};
use std::time::{Duration, Instant};

use nix::sys::signal::{SigHandler, Signal, signal};
use serde::{Deserialize, Serialize};

use crate::context::{Input, OperationContext, WriteGate};
use crate::errors::{FsError, errno_name};
use crate::files;
use crate::frame::{
    Frame, FrameSender, MAGIC, PROTOCOL_VERSION, client, read_frame, server, start_writer,
};
use crate::panics::{AbortOnPanic, contain, warn};
use crate::process::{self, RunningProcess, StartingProcess};
use crate::supervise::{CommandSpec, Status};

const WRITE_FINISH_LIMIT: Duration = Duration::from_secs(30);
/// Longer than a supervisor needs to end its command.
const COMMAND_END_LIMIT: Duration = Duration::from_secs(5);

#[derive(Deserialize)]
struct Operation<'a> {
    op: &'a str,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Hello {
    protocol: u32,
    version: &'static str,
    home: String,
}

enum Call {
    Files(OperationContext),
    Starting(Arc<StartingProcess>),
    Process(Arc<RunningProcess>),
}

pub struct Session {
    calls: Mutex<HashMap<u32, Call>>,
    processes_changed: Condvar,
    writes: Arc<WriteGate>,
    started: Instant,
    last_received_ms: AtomicU64,
    ending: OnceLock<()>,
}

pub fn serve(liveness: Option<Duration>) -> ExitCode {
    let _guard = AbortOnPanic;
    let session = Arc::new(Session::new());
    // Comes before the greeting, which tells Core that calls can start.
    if let Err(error) = start_watching(&session, liveness) {
        warn(&format!("could not start: {error}"));
        return ExitCode::FAILURE;
    }
    let mut stdout = io::stdout();
    if stdout
        .write_all(MAGIC)
        .and_then(|()| stdout.flush())
        .is_err()
    {
        return ExitCode::FAILURE;
    }
    let end = {
        let session = Arc::clone(&session);
        move || session.end()
    };
    let Ok((frames, writer)) = start_writer(stdout, end) else {
        return ExitCode::FAILURE;
    };
    let hello = Hello {
        protocol: PROTOCOL_VERSION,
        version: env!("CARGO_PKG_VERSION"),
        home: std::env::var("HOME").unwrap_or_default(),
    };
    if let Ok(payload) = serde_json::to_vec(&hello) {
        let _ = frames.send(server::HELLO, 0, &payload);
    }

    let mut input = io::BufReader::with_capacity(
        64 * 1024,
        Watched {
            input: io::stdin(),
            session: Arc::clone(&session),
        },
    );
    loop {
        match read_frame(&mut input) {
            Ok(Some(frame)) => session.receive(frame, &frames),
            Ok(None) => break,
            Err(error) => {
                warn(&format!("lost the session: {error}"));
                break;
            }
        }
    }
    drop(writer);
    session.end()
}

fn start_watching(session: &Arc<Session>, liveness: Option<Duration>) -> io::Result<()> {
    let mut stops = stop_signals()?;
    std::thread::Builder::new().spawn({
        let session = Arc::clone(session);
        move || {
            let _guard = AbortOnPanic;
            if stops.read_exact(&mut [0]).is_ok() {
                session.end();
            }
        }
    })?;
    let Some(limit) = liveness else {
        return Ok(());
    };
    let session = Arc::clone(session);
    std::thread::Builder::new().spawn(move || {
        let _guard = AbortOnPanic;
        session.end_after_silence(limit);
    })?;
    Ok(())
}

static STOP_SIGNAL_PIPE: AtomicI32 = AtomicI32::new(-1);

/// Gets a byte when something asks the runner to stop, so that it ends its commands first. Ctrl-C in
/// Core's terminal also reaches the runner, but Core decides what that means.
fn stop_signals() -> io::Result<PipeReader> {
    extern "C" fn note(signal: i32) {
        if signal == Signal::SIGINT as i32 {
            return;
        }
        // SAFETY: the pipe stays open for the whole life of the process.
        let pipe = unsafe { BorrowedFd::borrow_raw(STOP_SIGNAL_PIPE.load(Ordering::Relaxed)) };
        let _ = nix::unistd::write(pipe, &[0]);
    }
    let (reader, writer) = io::pipe()?;
    STOP_SIGNAL_PIPE.store(writer.into_raw_fd(), Ordering::Relaxed);
    for stop in [Signal::SIGTERM, Signal::SIGHUP, Signal::SIGINT] {
        // SAFETY: the handler only loads an atomic and writes to a pipe.
        unsafe { signal(stop, SigHandler::Handler(note)) }?;
    }
    Ok(reader)
}

/// Notes when data arrives, so that one large frame also counts as a sign of life.
struct Watched<R> {
    input: R,
    session: Arc<Session>,
}

impl<R: Read> Read for Watched<R> {
    fn read(&mut self, buffer: &mut [u8]) -> io::Result<usize> {
        let read = self.input.read(buffer)?;
        self.session
            .last_received_ms
            .store(self.session.elapsed_ms(), Ordering::Relaxed);
        Ok(read)
    }
}

impl Session {
    fn new() -> Self {
        Self {
            calls: Mutex::new(HashMap::new()),
            processes_changed: Condvar::new(),
            writes: Arc::default(),
            started: Instant::now(),
            last_received_ms: AtomicU64::new(0),
            ending: OnceLock::new(),
        }
    }

    fn elapsed_ms(&self) -> u64 {
        self.started.elapsed().as_millis() as u64
    }

    fn end_after_silence(&self, limit: Duration) {
        let limit = limit.as_millis() as u64;
        loop {
            let silence = self
                .elapsed_ms()
                .saturating_sub(self.last_received_ms.load(Ordering::Relaxed));
            if silence >= limit {
                warn(&format!("Core has been silent for {silence} ms"));
                self.end();
            }
            std::thread::sleep(Duration::from_millis(limit - silence));
        }
    }

    fn receive(self: &Arc<Self>, frame: Frame, frames: &FrameSender) {
        match frame.kind {
            client::PING => {
                let _ = frames.send(server::PONG, 0, &[]);
            }
            client::REQUEST => self.start_call(frame, frames),
            _ => self.update_call(&frame),
        }
    }

    fn update_call(&self, frame: &Frame) {
        let calls = lock(&self.calls);
        // A frame can cross the reply that ended its call.
        match (calls.get(&frame.id), frame.kind) {
            (Some(Call::Files(context)), client::INPUT) => context.input.push(&frame.payload),
            (Some(Call::Files(context)), client::INPUT_END) => context.input.end(),
            (Some(Call::Files(context)), client::CANCEL) => context.cancel(),
            (Some(Call::Starting(process)), client::CANCEL) => process.cancel(),
            (Some(Call::Process(process)), client::ACK) => process.acknowledge(&frame.payload),
            // Core cancels a start until it learns that the command runs.
            (Some(Call::Process(process)), client::TERMINATE | client::CANCEL) => {
                process.terminate();
            }
            (Some(Call::Process(process)), client::KILL) => process.kill(),
            (Some(Call::Process(process)), client::RELEASE) => process.release(),
            _ => {}
        }
    }

    fn start_call(self: &Arc<Self>, frame: Frame, frames: &FrameSender) {
        let id = frame.id;
        let started = serde_json::from_slice::<Operation>(&frame.payload).and_then(|operation| {
            if operation.op == "spawn" {
                self.start_process(id, serde_json::from_slice(&frame.payload)?, frames);
                return Ok(());
            }
            self.start_operation(id, serde_json::from_slice(&frame.payload)?, frames);
            Ok(())
        });
        if let Err(error) = started {
            let failure = FsError::other("EPROTO", format!("invalid request: {error}"));
            let _ = reply(frames, id, Err(failure));
        }
    }

    /// False once the session ends, because its end looks at the calls only once.
    fn admit(&self, id: u32, call: Call) -> bool {
        let mut calls = lock(&self.calls);
        if self.ending.get().is_some() {
            return false;
        }
        calls.insert(id, call);
        true
    }

    /// Starting looks at the working directory, which can hang on a network mount.
    fn start_process(self: &Arc<Self>, id: u32, spec: CommandSpec, frames: &FrameSender) {
        let starting = Arc::new(StartingProcess::default());
        if !self.admit(id, Call::Starting(Arc::clone(&starting))) {
            return;
        }
        let session = Arc::clone(self);
        let frames = frames.clone();
        self.start_thread(id, &frames.clone(), move || {
            let register = |process| {
                lock(&session.calls).insert(id, Call::Process(process));
            };
            let ended = contain(|| process::run(id, &spec, &starting, &frames, register));
            let call = session.finish_call(id);
            match (ended, call) {
                (Ok(()), _) => {}
                (Err(_), Some(Call::Process(process))) => give_up(id, &process, &frames),
                (Err(error), _) => {
                    let _ = reply(&frames, id, Err(error));
                }
            }
        });
    }

    /// A host that is out of threads fails the call, not the session.
    fn start_thread(&self, id: u32, frames: &FrameSender, run: impl FnOnce() + Send + 'static) {
        if let Err(error) = std::thread::Builder::new().spawn(run) {
            self.finish_call(id);
            let _ = reply(
                frames,
                id,
                Err(FsError::other(
                    errno_name(&error),
                    format!("could not start a thread for the call: {error}"),
                )),
            );
        }
    }

    fn start_operation(self: &Arc<Self>, id: u32, request: files::Request, frames: &FrameSender) {
        let context = OperationContext::new(
            Input::new({
                let frames = frames.clone();
                move |used| {
                    let _ = frames.send(server::INPUT_ACK, id, &(used as u32).to_be_bytes());
                }
            }),
            Arc::clone(&self.writes),
        );
        if !self.admit(id, Call::Files(context.clone())) {
            return;
        }
        let session = Arc::clone(self);
        let frames = frames.clone();
        self.start_thread(id, &frames.clone(), move || {
            let result = contain(|| files::handle(request, &context));
            session.finish_call(id);
            let _ = reply(&frames, id, result);
        });
    }

    fn finish_call(&self, id: u32) -> Option<Call> {
        let call = lock(&self.calls).remove(&id);
        self.processes_changed.notify_all();
        call
    }

    /// Runs once. A second caller waits for the exit.
    fn end(&self) -> ! {
        if self.ending.set(()).is_err() {
            loop {
                std::thread::park();
            }
        }
        self.writes.close();
        let calls = lock(&self.calls);
        for call in calls.values() {
            match call {
                Call::Files(context) => context.cancel(),
                Call::Starting(process) => process.cancel(),
                Call::Process(process) => process.disconnect(),
            }
        }
        let _ = self
            .processes_changed
            .wait_timeout_while(calls, COMMAND_END_LIMIT, |calls| {
                calls.values().any(|call| matches!(call, Call::Process(_)))
            });
        self.writes.wait_until_idle(WRITE_FINISH_LIMIT);
        std::process::exit(0)
    }
}

/// Core knows that the command runs, but nobody follows it anymore.
fn give_up(id: u32, process: &RunningProcess, frames: &FrameSender) {
    process.disconnect();
    let unknown = Status::Exited {
        code: None,
        signal: None,
    };
    if let Ok(payload) = serde_json::to_vec(&unknown) {
        let _ = frames.send(server::EXIT, id, &payload);
    }
}

fn reply(
    frames: &FrameSender,
    id: u32,
    result: Result<files::Reply, FsError>,
) -> Result<(), crate::frame::Disconnected> {
    match result {
        Ok(reply) => {
            let mut json = b"{\"value\":".to_vec();
            json.extend_from_slice(&reply.json);
            json.push(b'}');
            frames.send_reply(id, &json, &reply.bytes)
        }
        Err(error) => {
            let json =
                serde_json::to_vec(&serde_json::json!({ "error": error })).unwrap_or_else(|_| {
                    b"{\"error\":{\"code\":\"UNKNOWN\",\"message\":\"\"}}".to_vec()
                });
            frames.send_reply(id, &json, &[])
        }
    }
}

fn lock<T>(mutex: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    mutex
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn admits_no_call_once_the_session_ends() {
        let session = Session::new();
        assert!(session.admit(1, Call::Starting(Arc::default())));
        session.ending.set(()).unwrap();
        assert!(!session.admit(2, Call::Starting(Arc::default())));
        assert_eq!(lock(&session.calls).len(), 1);
    }
}
