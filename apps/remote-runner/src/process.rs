//! The runner's side of one supervised command: starts the supervisor, passes its output to Core
//! within the stream window, and reports how the command ended.

use std::io::{self, BufRead, BufReader, PipeReader, PipeWriter, Read, Write};
use std::os::fd::{AsFd, OwnedFd};
use std::os::unix::net::UnixStream;
use std::process::{Child, Command, Stdio};
use std::sync::{Arc, Condvar, Mutex, MutexGuard};

use nix::poll::{PollFd, PollFlags, PollTimeout, poll};
use nix::sys::signal::{Signal, killpg};
use nix::unistd::Pid;

use crate::context::aborted;
use crate::errors::FsError;
use crate::frame::{CHUNK_BYTES, FrameSender, STREAM_WINDOW_BYTES, server};
use crate::panics::AbortOnPanic;
use crate::supervise::{CONTROL_KILL, CONTROL_RELEASE, CONTROL_TERMINATE, CommandSpec, Status};

/// macOS cannot create a pipe that is closed on exec in one step, so starts take turns there.
static STARTING: Mutex<()> = Mutex::new(());

#[derive(Default)]
struct Progress {
    exited: bool,
    open_streams: u8,
    released: bool,
    credit: [usize; 2],
}

struct Shared {
    progress: Mutex<Progress>,
    changed: Condvar,
}

pub struct RunningProcess {
    shared: Arc<Shared>,
    control: UnixStream,
    /// Dropping it wakes the output readers.
    wake: Mutex<Option<PipeWriter>>,
}

/// A command whose supervisor has not said yet that it runs.
#[derive(Default)]
pub struct StartingProcess {
    state: Mutex<StartingState>,
}

#[derive(Default)]
struct StartingState {
    cancelled: bool,
    control: Option<UnixStream>,
}

impl StartingProcess {
    /// The supervisor sees the end of its input. Then it does not start the command, or ends it.
    pub fn cancel(&self) {
        let mut state = self.lock();
        state.cancelled = true;
        if let Some(control) = &state.control {
            let _ = control.shutdown(std::net::Shutdown::Write);
        }
    }

    /// Comes before the spec, so that a cancellation finds the socket while the spec is on its way.
    /// Writing the spec can block, so it happens without the lock.
    fn begin(&self, control: &UnixStream) -> io::Result<()> {
        let mut state = self.lock();
        if state.cancelled {
            return Err(io::ErrorKind::Interrupted.into());
        }
        state.control = Some(control.try_clone()?);
        Ok(())
    }

    fn is_cancelled(&self) -> bool {
        self.lock().cancelled
    }

    fn lock(&self) -> MutexGuard<'_, StartingState> {
        self.state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }
}

struct OutputStream {
    index: usize,
    data_kind: u8,
    end_kind: u8,
}

const OUTPUT_STREAMS: [OutputStream; 2] = [
    OutputStream {
        index: 0,
        data_kind: server::STDOUT,
        end_kind: server::STDOUT_END,
    },
    OutputStream {
        index: 1,
        data_kind: server::STDERR,
        end_kind: server::STDERR_END,
    },
];

/// Returns when the command and its supervisor have ended, or with the reason why it did not start.
pub fn run(
    id: u32,
    spec: &CommandSpec,
    starting: &StartingProcess,
    frames: &FrameSender,
    register: impl FnOnce(Arc<RunningProcess>),
) -> Result<(), FsError> {
    let internal = |error: io::Error| {
        FsError::other(
            "ESUPERVISOR",
            format!("could not start the command's supervisor: {error}"),
        )
    };
    let encoded = serde_json::to_vec(spec).map_err(|error| internal(error.into()))?;
    let (mut child, control) = spawn_supervisor().map_err(internal)?;
    let result = (|| {
        let stdout = child.stdout.take().ok_or(io::ErrorKind::BrokenPipe)?;
        let stderr = child.stderr.take().ok_or(io::ErrorKind::BrokenPipe)?;
        let outputs = [OwnedFd::from(stdout), OwnedFd::from(stderr)];
        starting.begin(&control)?;
        let mut writer = &control;
        writer.write_all(&(encoded.len() as u32).to_be_bytes())?;
        writer.write_all(&encoded)?;
        let mut statuses = BufReader::new(control.try_clone()?);
        let first = read_status(&mut statuses)?;
        let (wake_reader, wake) = {
            let _turn = take_turn();
            io::pipe()?
        };
        Ok::<_, io::Error>((outputs, statuses, first, wake_reader, wake))
    })();
    let (outputs, mut statuses, first, wake_reader, wake) = match result {
        Ok(started) => started,
        Err(error) => {
            let _ = control.shutdown(std::net::Shutdown::Both);
            let _ = child.wait();
            if starting.is_cancelled() {
                return Err(aborted());
            }
            return Err(internal(error));
        }
    };
    let pid = match first {
        Status::Started { pid } => pid,
        Status::Failed {
            code,
            message,
            cwd_missing,
        } => {
            let _ = child.wait();
            if starting.is_cancelled() {
                return Err(aborted());
            }
            let kind = if cwd_missing { "cwd" } else { "spawn" };
            return Err(FsError::other(&format!("{kind}:{code}"), message));
        }
        Status::Exited { .. } => return Err(internal(io::ErrorKind::InvalidData.into())),
    };

    let shared = Arc::new(Shared {
        progress: Mutex::new(Progress {
            open_streams: OUTPUT_STREAMS.len() as u8,
            ..Progress::default()
        }),
        changed: Condvar::new(),
    });
    let process = Arc::new(RunningProcess {
        shared: Arc::clone(&shared),
        control,
        wake: Mutex::new(Some(wake)),
    });
    // The readers have no credit yet, so Core learns about the start before it gets output.
    if let Err(error) = start_readers(id, outputs, wake_reader, &shared, frames) {
        process.disconnect();
        let _ = child.wait();
        return Err(internal(error));
    }
    // Core can answer the start at once, so the process must be known before that.
    register(process);
    let _ = frames.send(server::STARTED, id, format!("{{\"pid\":{pid}}}").as_bytes());
    shared.update(|progress| progress.credit = [STREAM_WINDOW_BYTES; 2]);
    follow_statuses(id, pid, &mut statuses, &shared, frames);
    let _ = child.wait();
    Ok(())
}

fn start_readers(
    id: u32,
    outputs: [OwnedFd; 2],
    wake_reader: PipeReader,
    shared: &Arc<Shared>,
    frames: &FrameSender,
) -> io::Result<()> {
    let wake_reader = Arc::new(wake_reader);
    for (stream, output) in OUTPUT_STREAMS.into_iter().zip(outputs) {
        let shared = Arc::clone(shared);
        let frames = frames.clone();
        let wake_reader = Arc::clone(&wake_reader);
        std::thread::Builder::new().spawn(move || {
            let _guard = AbortOnPanic;
            pump(id, &stream, output, &wake_reader, &shared, &frames);
            shared.update(|progress| progress.open_streams -= 1);
            let _ = frames.send(stream.end_kind, id, &[]);
        })?;
    }
    Ok(())
}

fn take_turn() -> MutexGuard<'static, ()> {
    STARTING
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

fn spawn_supervisor() -> io::Result<(Child, UnixStream)> {
    let _turn = take_turn();
    let (control, supervisor_end) = UnixStream::pair()?;
    let child = runner_command()?
        .arg("supervise")
        .stdin(Stdio::from(OwnedFd::from(supervisor_end)))
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()?;
    Ok((child, control))
}

/// Works on Linux even when an update replaced the file of this executable.
#[cfg(target_os = "linux")]
fn runner_command() -> io::Result<Command> {
    Ok(Command::new("/proc/self/exe"))
}

#[cfg(not(target_os = "linux"))]
fn runner_command() -> io::Result<Command> {
    Ok(Command::new(std::env::current_exe()?))
}

fn read_status(statuses: &mut impl BufRead) -> io::Result<Status> {
    let mut line = String::new();
    if statuses.read_line(&mut line)? == 0 {
        return Err(io::ErrorKind::UnexpectedEof.into());
    }
    Ok(serde_json::from_str(&line)?)
}

fn follow_statuses(
    id: u32,
    pid: i32,
    statuses: &mut impl BufRead,
    shared: &Shared,
    frames: &FrameSender,
) {
    let status = read_status(statuses).unwrap_or_else(|_| {
        // Something killed the supervisor, so nobody else can end the command.
        let _ = killpg(Pid::from_raw(pid), Signal::SIGKILL);
        Status::Exited {
            code: None,
            signal: None,
        }
    });
    shared.update(|progress| progress.exited = true);
    if let Ok(payload) = serde_json::to_vec(&status) {
        let _ = frames.send(server::EXIT, id, &payload);
    }
    let _ = io::copy(statuses, &mut io::sink());
}

fn pump(
    id: u32,
    stream: &OutputStream,
    output: OwnedFd,
    wake: &PipeReader,
    shared: &Shared,
    frames: &FrameSender,
) {
    let mut output = PipeReader::from(output);
    let mut buffer = vec![0u8; CHUNK_BYTES];
    loop {
        let Some(credit) = shared.wait_for_credit(stream.index) else {
            return;
        };
        if !wait_for_output(&output, wake) {
            return;
        }
        let read = match output.read(&mut buffer[..credit.min(CHUNK_BYTES)]) {
            Ok(0) => return,
            Ok(read) => read,
            Err(error) if error.kind() == io::ErrorKind::Interrupted => continue,
            Err(_) => return,
        };
        shared.update(|progress| progress.credit[stream.index] -= read);
        if frames.send(stream.data_kind, id, &buffer[..read]).is_err() {
            return;
        }
    }
}

/// False when Core no longer wants the output.
fn wait_for_output(output: &PipeReader, wake: &PipeReader) -> bool {
    loop {
        let mut waiting = [
            PollFd::new(output.as_fd(), PollFlags::POLLIN),
            PollFd::new(wake.as_fd(), PollFlags::POLLIN),
        ];
        match poll(&mut waiting, PollTimeout::NONE) {
            Ok(_) => {}
            Err(nix::errno::Errno::EINTR) => continue,
            Err(_) => return false,
        }
        let ready = |index: usize| {
            waiting[index]
                .revents()
                .is_some_and(|events| !events.is_empty())
        };
        if ready(1) {
            return false;
        }
        if ready(0) {
            return true;
        }
    }
}

impl Shared {
    fn update(&self, change: impl FnOnce(&mut Progress)) {
        let mut progress = self
            .progress
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        change(&mut progress);
        self.changed.notify_all();
    }

    fn wait_for_credit(&self, index: usize) -> Option<usize> {
        let progress = self
            .progress
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let progress = self
            .changed
            .wait_while(progress, |progress| {
                !progress.released && progress.credit[index] == 0
            })
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        (!progress.released).then_some(progress.credit[index])
    }
}

impl RunningProcess {
    pub fn acknowledge(&self, payload: &[u8]) {
        let [stream, count @ ..] = payload else {
            return;
        };
        let (Ok(count), 0..2) = (count.try_into().map(u32::from_be_bytes), *stream) else {
            return;
        };
        let index = *stream as usize;
        self.shared
            .update(|progress| progress.credit[index] += count as usize);
    }

    pub fn terminate(&self) {
        self.control_byte(CONTROL_TERMINATE);
    }

    pub fn kill(&self) {
        self.control_byte(CONTROL_KILL);
    }

    /// Lets the supervisor go without ending what the command left behind.
    pub fn release(&self) {
        self.control_byte(CONTROL_RELEASE);
        self.stop_reading();
    }

    /// Core is gone. A finished command keeps what it left behind; any other one ends.
    pub fn disconnect(&self) {
        let finished = {
            let progress = self
                .shared
                .progress
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            progress.exited && progress.open_streams == 0
        };
        if finished {
            return self.release();
        }
        let _ = self.control.shutdown(std::net::Shutdown::Write);
        self.stop_reading();
    }

    fn control_byte(&self, byte: u8) {
        let _ = (&self.control).write_all(&[byte]);
    }

    fn stop_reading(&self) {
        self.shared.update(|progress| progress.released = true);
        self.wake
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .take();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_cancellation_does_not_wait_for_a_spec_that_nobody_reads() {
        let (control, mut supervisor) = UnixStream::pair().unwrap();
        let starting = StartingProcess::default();
        starting.begin(&control).unwrap();
        let spec = vec![0u8; 16 * 1024 * 1024];
        let sent = spec.len();
        let writer = std::thread::spawn(move || (&control).write_all(&spec));
        supervisor.read_exact(&mut [0]).unwrap();
        starting.cancel();
        let mut rest = Vec::new();
        supervisor.read_to_end(&mut rest).unwrap();
        assert!(rest.len() + 1 < sent);
        assert!(writer.join().unwrap().is_err());
    }

    #[test]
    fn a_cancelled_start_sends_nothing() {
        let (control, _supervisor) = UnixStream::pair().unwrap();
        let starting = StartingProcess::default();
        starting.cancel();
        assert!(starting.begin(&control).is_err());
    }
}
