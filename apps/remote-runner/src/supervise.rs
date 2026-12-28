//! `lilac-remote supervise` runs one command and owns everything that it starts.
//!
//! Each command has its own supervisor process, so that ending one command cannot touch another,
//! and so that a runner that dies takes its unfinished commands with it. The supervisor's stdin is
//! a socket to the runner: the spec arrives on it, then single control bytes, and status lines go
//! back. Its stdout and stderr are the command's.
//!
//! The command runs in its own session, so its process group holds every descendant that does not
//! call `setsid` itself. On Linux the supervisor is a subreaper, so the ones that do stay attached
//! to it until it exits.

use std::collections::BTreeMap;
use std::io::{Read, Write};
use std::os::fd::{AsFd, FromRawFd, OwnedFd};
use std::os::unix::ffi::OsStrExt;
use std::os::unix::net::UnixStream;
use std::os::unix::process::CommandExt;
use std::path::PathBuf;
use std::process::{Command, ExitCode, Stdio};
use std::sync::mpsc::channel;
use std::sync::{Arc, Mutex, MutexGuard};
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

use nix::errno::Errno;
use nix::libc;
use nix::poll::{PollFd, PollFlags, PollTimeout, poll};
use nix::sys::signal::{SigHandler, Signal, killpg, signal};
use nix::unistd::{Pid, setsid};
use serde::{Deserialize, Serialize};

use crate::errors::errno_name;
use crate::panics::AbortOnPanic;

const KILL_GRACE: Duration = Duration::from_secs(2);
const POLL_INTERVAL: Duration = Duration::from_millis(25);

pub const CONTROL_TERMINATE: u8 = b'T';
pub const CONTROL_KILL: u8 = b'K';
pub const CONTROL_RELEASE: u8 = b'X';

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CommandSpec {
    pub args: Vec<String>,
    /// Passed as a file after `args`, because one argument cannot hold a long script.
    pub script: Option<String>,
    /// Files that the script names. The script gets the paths of private copies instead.
    #[serde(default)]
    pub files: Vec<CommandFile>,
    /// `~` and `~/...` expand to `$HOME`.
    pub cwd: Option<String>,
    pub env: BTreeMap<String, String>,
    /// Adds `env` to the runner's own environment instead of replacing it.
    pub inherit_env: bool,
    /// Also ends descendants that left the command's process group.
    pub kill_tree: bool,
}

#[derive(Debug, Serialize, Deserialize)]
pub struct CommandFile {
    pub path: String,
    pub content: String,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum Status {
    Started {
        pid: i32,
    },
    Failed {
        code: String,
        message: String,
        #[serde(rename = "cwdMissing")]
        cwd_missing: bool,
    },
    Exited {
        code: Option<i32>,
        signal: Option<String>,
    },
}

pub fn run() -> ExitCode {
    let _guard = AbortOnPanic;
    // SAFETY: the runner starts this process with the socket as fd 0, and nothing else owns it.
    let mut control = UnixStream::from(unsafe { OwnedFd::from_raw_fd(0) });
    let Some(spec) = read_spec(&mut control) else {
        eprintln!("lilac-remote: supervise needs a command spec");
        return ExitCode::FAILURE;
    };
    #[cfg(target_os = "linux")]
    let _ = nix::sys::prctl::set_child_subreaper(true);

    let inherited = ignore_stop_signals();
    // The thread comes first, because nothing may fail after the command has started.
    let (commands, to_reap) = channel::<(Pid, Arc<Exit>)>();
    let reaper = std::thread::Builder::new().spawn(move || {
        let _guard = AbortOnPanic;
        if let Ok((group, exit)) = to_reap.recv() {
            reap(group, &exit);
        }
    });
    let started = match reaper {
        Ok(_) => start(&spec, inherited, &control),
        Err(error) => Err(start_failure(&error, false)),
    };
    release_output();
    // The files are removed when the supervisor ends.
    let (group, _files) = match started {
        Ok(started) => started,
        Err(status) => {
            report(&mut control, &status);
            return ExitCode::FAILURE;
        }
    };
    report(
        &mut control,
        &Status::Started {
            pid: group.as_raw(),
        },
    );

    let Ok(status_socket) = control.try_clone() else {
        let _ = killpg(group, Signal::SIGKILL);
        return ExitCode::FAILURE;
    };
    let exit = Arc::new(Exit::new(status_socket));
    let _ = commands.send((group, Arc::clone(&exit)));
    Supervisor {
        group,
        exit,
        kill_tree: spec.kill_tree,
        termination: None,
    }
    .obey(control);
    ExitCode::SUCCESS
}

fn read_spec(control: &mut UnixStream) -> Option<CommandSpec> {
    let mut length = [0u8; 4];
    control.read_exact(&mut length).ok()?;
    let mut spec = vec![0u8; u32::from_be_bytes(length) as usize];
    control.read_exact(&mut spec).ok()?;
    serde_json::from_slice(&spec).ok()
}

fn report(control: &mut UnixStream, status: &Status) {
    if let Ok(mut line) = serde_json::to_vec(status) {
        line.push(b'\n');
        let _ = control.write_all(&line);
    }
}

/// The reader of the command's output must see its end when the command's own processes are gone.
fn release_output() {
    if let Ok(null) = std::fs::OpenOptions::new().write(true).open("/dev/null") {
        let _ = nix::unistd::dup2_stdout(null.as_fd());
        let _ = nix::unistd::dup2_stderr(null.as_fd());
    }
}

/// The end of the command. While its descendants are being ended the report waits for them, so that
/// nothing of a stopped command runs when Core learns that it ended.
struct Exit {
    state: Mutex<ExitState>,
}

struct ExitState {
    control: UnixStream,
    has_exited: bool,
    running_endings: u32,
    held: Option<Status>,
}

impl Exit {
    fn new(control: UnixStream) -> Self {
        Self {
            state: Mutex::new(ExitState {
                control,
                has_exited: false,
                running_endings: 0,
                held: None,
            }),
        }
    }

    fn lock(&self) -> MutexGuard<'_, ExitState> {
        self.state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    fn has_happened(&self) -> bool {
        self.lock().has_exited
    }

    /// The command is gone a moment before the reaper reports it, and the report ends with this process.
    fn wait_until_reported(&self) {
        let deadline = Instant::now() + KILL_GRACE;
        while !self.has_happened() && Instant::now() < deadline {
            std::thread::sleep(POLL_INTERVAL);
        }
    }

    fn record(&self, status: Status) {
        let mut state = self.lock();
        state.has_exited = true;
        if state.running_endings > 0 {
            state.held = Some(status);
            return;
        }
        report(&mut state.control, &status);
    }

    fn hold_during(&self, end: impl FnOnce()) {
        self.lock().running_endings += 1;
        end();
        let mut state = self.lock();
        state.running_endings -= 1;
        if state.running_endings > 0 {
            return;
        }
        if let Some(status) = state.held.take() {
            report(&mut state.control, &status);
        }
    }
}

struct Supervisor {
    group: Pid,
    exit: Arc<Exit>,
    kill_tree: bool,
    termination: Option<JoinHandle<()>>,
}

impl Supervisor {
    fn obey(mut self, mut control: UnixStream) {
        let mut byte = [0u8; 1];
        loop {
            match control.read(&mut byte) {
                Err(error) if error.kind() == std::io::ErrorKind::Interrupted => continue,
                Ok(0) | Err(_) => return self.finish(),
                Ok(_) => {}
            }
            match byte[0] {
                CONTROL_TERMINATE => self.terminate(),
                CONTROL_KILL => self.kill(),
                CONTROL_RELEASE => return self.release(),
                _ => {}
            }
        }
    }

    /// What an exited command left outside its process group is meant to stay.
    fn owns_tree(&self) -> bool {
        self.kill_tree && !self.exit.has_happened()
    }

    fn terminate(&mut self) {
        if self.termination.is_some() {
            return;
        }
        if !self.owns_tree() {
            let _ = killpg(self.group, Signal::SIGTERM);
            return;
        }
        let group = self.group;
        let exit = Arc::clone(&self.exit);
        let termination = std::thread::Builder::new().spawn(move || {
            let _guard = AbortOnPanic;
            exit.hold_during(|| end_tree(group));
        });
        match termination {
            Ok(termination) => self.termination = Some(termination),
            // Without a thread, a kill has to wait for the grace period.
            Err(_) => self.exit.hold_during(|| end_tree(group)),
        }
    }

    fn kill(&self) {
        if !self.owns_tree() {
            let _ = killpg(self.group, Signal::SIGKILL);
            return;
        }
        self.exit.hold_during(|| {
            let _ = killpg(self.group, Signal::SIGKILL);
            kill_adopted_descendants();
        });
    }

    /// Nobody needs the command anymore. A command that still runs ends.
    fn release(self) {
        if self.termination.is_some() || !self.exit.has_happened() {
            self.finish();
        }
    }

    /// The runner is gone or gave the command up.
    fn finish(self) {
        let owns_tree = self.owns_tree();
        match self.termination {
            Some(termination) => {
                let _ = termination.join();
            }
            None if owns_tree => self.exit.hold_during(|| end_tree(self.group)),
            None => end_group(self.group),
        }
        self.exit.wait_until_reported();
    }
}

fn end_group(group: Pid) {
    let _ = killpg(group, Signal::SIGTERM);
    let deadline = Instant::now() + KILL_GRACE;
    while group_alive(group) && Instant::now() < deadline {
        std::thread::sleep(POLL_INTERVAL);
    }
    let _ = killpg(group, Signal::SIGKILL);
}

fn end_tree(group: Pid) {
    end_group(group);
    kill_adopted_descendants();
}

fn group_alive(group: Pid) -> bool {
    !matches!(killpg(group, None), Err(Errno::ESRCH))
}

/// A service manager signals every process of the runner. The supervisor has to outlive that, because
/// it ends the command when the runner is gone. Returns what the command has to get back.
fn ignore_stop_signals() -> [(Signal, SigHandler); 3] {
    [Signal::SIGTERM, Signal::SIGINT, Signal::SIGHUP].map(|stop| {
        // SAFETY: ignoring a signal installs no handler code.
        let inherited = unsafe { signal(stop, SigHandler::SigIgn) };
        (stop, inherited.unwrap_or(SigHandler::SigDfl))
    })
}

fn start_failure(error: &std::io::Error, cwd_missing: bool) -> Status {
    Status::Failed {
        code: errno_name(error).to_string(),
        message: error.to_string(),
        cwd_missing,
    }
}

fn start(
    spec: &CommandSpec,
    inherited: [(Signal, SigHandler); 3],
    control: &UnixStream,
) -> Result<(Pid, Vec<PrivateFile>), Status> {
    let failed = start_failure;
    let cwd = resolve_cwd(spec.cwd.as_deref()).map_err(|error| failed(&error, true))?;
    let files = write_script(spec).map_err(|error| failed(&error, false))?;
    let Some((program, args)) = spec.args.split_first() else {
        return Err(failed(&std::io::ErrorKind::InvalidInput.into(), false));
    };
    let mut command = Command::new(program);
    command.args(args).stdin(Stdio::null());
    if let Some(script) = files.last() {
        command.arg(&script.path);
    }
    if let Some(cwd) = &cwd {
        command.current_dir(cwd);
    }
    if !spec.inherit_env {
        command.env_clear();
    }
    command.envs(&spec.env);
    // SAFETY: setsid and signal are async-signal-safe and touch no state shared with the parent.
    unsafe {
        command.pre_exec(move || {
            for (stop, handler) in inherited {
                signal(stop, handler)?;
            }
            setsid()?;
            Ok(())
        });
    }
    // The working directory and the files can be on a slow mount, so the runner can have cancelled the
    // command or be gone by now.
    if has_input(control) {
        return Err(failed(&Errno::ECANCELED.into(), false));
    }
    let child = command.spawn().map_err(|error| failed(&error, false))?;
    Ok((Pid::from_raw(child.id() as i32), files))
}

fn has_input(control: &UnixStream) -> bool {
    let mut waiting = [PollFd::new(control.as_fd(), PollFlags::POLLIN)];
    poll(&mut waiting, PollTimeout::ZERO).is_ok_and(|ready| ready > 0)
}

/// The script comes last, after the files that it names.
fn write_script(spec: &CommandSpec) -> std::io::Result<Vec<PrivateFile>> {
    let Some(script) = &spec.script else {
        return Ok(Vec::new());
    };
    let mut script = script.clone();
    let mut files = Vec::new();
    for file in &spec.files {
        let copy = PrivateFile::create(&file.content, "")?;
        script = script.replace(&file.path, &copy.path.to_string_lossy());
        files.push(copy);
    }
    files.push(PrivateFile::create(&script, ".sh")?);
    Ok(files)
}

fn resolve_cwd(cwd: Option<&str>) -> std::io::Result<Option<PathBuf>> {
    let Some(cwd) = cwd.filter(|cwd| !cwd.is_empty()) else {
        return Ok(None);
    };
    let home = std::env::var_os("HOME").map(PathBuf::from);
    let expanded = match (cwd, &home) {
        ("~", Some(home)) => home.clone(),
        (cwd, Some(home)) if cwd.starts_with("~/") => home.join(&cwd[2..]),
        (cwd, _) => PathBuf::from(cwd),
    };
    if !std::fs::metadata(&expanded)?.is_dir() {
        return Err(std::io::Error::from_raw_os_error(Errno::ENOTDIR as i32));
    }
    Ok(Some(expanded))
}

/// Reports how the command ended, and keeps collecting the descendants that Linux hands over.
fn reap(group: Pid, exit: &Exit) {
    loop {
        let mut status = 0;
        // SAFETY: waitpid only writes to the status.
        let pid = unsafe { libc::waitpid(-1, &mut status, 0) };
        if pid < 0 && Errno::last() == Errno::EINTR {
            continue;
        }
        if pid < 0 {
            return;
        }
        if pid == group.as_raw() {
            exit.record(describe_exit(status));
        }
    }
}

/// The code is the one that a shell reports. Signal numbers differ between systems, and `nix` has no
/// names for real-time signals.
fn describe_exit(status: i32) -> Status {
    if !libc::WIFSIGNALED(status) {
        return Status::Exited {
            code: Some(libc::WEXITSTATUS(status)),
            signal: None,
        };
    }
    let number = libc::WTERMSIG(status);
    Status::Exited {
        code: Some(128 + number),
        signal: Signal::try_from(number)
            .ok()
            .map(|signal| signal.as_str().to_string()),
    }
}

#[cfg(target_os = "linux")]
fn kill_adopted_descendants() {
    use nix::sys::signal::kill;
    let supervisor = nix::unistd::getpid();
    // Killing one generation can hand its children to the supervisor, so repeat until none remain.
    for _ in 0..64 {
        let children = children_of(supervisor);
        if children.is_empty() {
            return;
        }
        for child in children {
            let _ = kill(child, Signal::SIGKILL);
        }
        std::thread::sleep(POLL_INTERVAL);
    }
}

#[cfg(not(target_os = "linux"))]
fn kill_adopted_descendants() {}

/// Every thread can have children of its own, so the list of one thread is not enough.
#[cfg(target_os = "linux")]
fn children_of(parent: Pid) -> Vec<Pid> {
    let Ok(entries) = std::fs::read_dir("/proc") else {
        return Vec::new();
    };
    let mut children = Vec::new();
    for entry in entries.flatten() {
        let Ok(pid) = entry.file_name().to_string_lossy().parse::<i32>() else {
            continue;
        };
        let Ok(stat) = std::fs::read_to_string(format!("/proc/{pid}/stat")) else {
            continue;
        };
        // The command name can contain spaces and parentheses, so parse after the last ')'.
        let Some((_, rest)) = stat.rsplit_once(')') else {
            continue;
        };
        let ppid = rest
            .split_whitespace()
            .nth(1)
            .and_then(|value| value.parse::<i32>().ok());
        if ppid == Some(parent.as_raw()) {
            children.push(Pid::from_raw(pid));
        }
    }
    children
}

/// A script can name a file without quotes, so its path must not need them.
fn script_safe_temp_dir() -> PathBuf {
    let dir = std::env::temp_dir();
    let is_safe = |byte: &u8| byte.is_ascii_alphanumeric() || b"/._-+".contains(byte);
    if dir.is_absolute() && dir.as_os_str().as_bytes().iter().all(is_safe) {
        return dir;
    }
    PathBuf::from("/tmp")
}

struct PrivateFile {
    path: PathBuf,
}

impl PrivateFile {
    fn create(content: &str, suffix: &str) -> std::io::Result<Self> {
        use std::os::unix::fs::OpenOptionsExt;
        let dir = script_safe_temp_dir();
        let pid = std::process::id();
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|elapsed| elapsed.subsec_nanos())
            .unwrap_or(0);
        for attempt in 0..16u32 {
            let path = dir.join(format!("lilac-remote-{pid}-{nanos}-{attempt}{suffix}"));
            match std::fs::OpenOptions::new()
                .write(true)
                .create_new(true)
                .mode(0o600)
                .open(&path)
            {
                Ok(mut file) => {
                    // Drop removes the file when the write fails.
                    let staged = Self { path };
                    file.write_all(content.as_bytes())?;
                    return Ok(staged);
                }
                Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => continue,
                Err(error) => return Err(error),
            }
        }
        Err(std::io::Error::other(
            "could not create a unique command file",
        ))
    }
}

impl Drop for PrivateFile {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.path);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_command_does_not_start_after_a_cancellation_or_without_its_runner() {
        let marker = std::env::temp_dir().join(format!("lilac-cancelled-{}", std::process::id()));
        let spec = CommandSpec {
            args: vec!["touch".into(), marker.to_string_lossy().into_owned()],
            script: None,
            files: Vec::new(),
            cwd: None,
            env: BTreeMap::new(),
            inherit_env: true,
            kill_tree: true,
        };
        let inherited = [Signal::SIGTERM, Signal::SIGINT, Signal::SIGHUP]
            .map(|signal| (signal, SigHandler::SigDfl));
        let (mut runner, control) = UnixStream::pair().unwrap();
        runner.write_all(&[CONTROL_TERMINATE]).unwrap();
        let (_, abandoned) = UnixStream::pair().unwrap();
        for control in [control, abandoned] {
            let started = start(&spec, inherited, &control).map(|(pid, _)| pid);
            assert!(
                matches!(&started, Err(Status::Failed { message, .. }) if message.contains("canceled")),
                "{started:?}"
            );
        }
        assert!(!marker.exists());
    }

    #[test]
    fn reports_signals_with_the_exit_code_of_a_shell_and_their_name() {
        for (number, expected) in [(libc::SIGKILL, Some("SIGKILL")), (64, None)] {
            let Status::Exited { code, signal } = describe_exit(number) else {
                panic!("expected an exit");
            };
            assert_eq!((code, signal.as_deref()), (Some(128 + number), expected));
        }
    }
}
